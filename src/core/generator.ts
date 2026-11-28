import { chat, chat_metadata, substituteParams, this_chid } from '@sillytavern/script';
import { getStCharacter, readCharacterFields } from '@/core/st-character';
import { persistGateEnter, persistGateExit } from '@/core/persist-gate';
import toastr from 'toastr';
import {
  getWorldInfoPrompt,
  loadWorldInfo,
  METADATA_KEY,
  selected_world_info,
  worldInfoCache,
} from '@sillytavern/scripts/world-info';
import { getRegexedString, regex_placement } from '@sillytavern/scripts/extensions/regex/engine';
import { uuidv4 } from '@sillytavern/scripts/utils';
import { power_user } from '@sillytavern/scripts/power-user';
import { resolvePool } from '@/core/pool-resolver';
import { applySamplingFloor } from '@/core/sampling';
import { resolveCount } from '@/core/resolve-count';
import { callSecondaryApiWithRetry, resolveCustomApi, type ChatMsg, type PresetScriptLayer } from '@/core/api-client';
import { resolvePresetPostProcessing } from '@/core/st-preset-scripts';
import {
  buildPresetMessages as expandPresetMessages,
  type InChatInjection,
  type PresetSlotContents,
} from '@/core/preset-messages';
import { renderPresetTask, renderMemorySummaryContent, MEMORY_SUMMARY_TAG } from '@/core/preset-task';
import { readActiveStPreset, type StPresetSnapshot } from '@/core/st-preset-source';
import { dedupOptions } from '@/core/option-dedup';
import {
  buildSceneText,
  injectKnowledgeBlock,
  renderKnowledgeInjectionDetailed,
  shouldInjectKnowledge,
} from '@/core/knowledge-injection';
import {
  commitKnowledgePatches,
  currentAnalysisMessageCount,
  isKnowledgeReportStale,
  knowledgeSkipLatest,
  knowledgeState,
  snapshotChatIdentity,
  takeSnapshot,
} from '@/core/knowledge-state';
import {
  adaptPromptForMerge,
  buildMergedKnowledgeTask,
  isModuleDroppedByMerge,
  needsMergeAdaptation,
  parseMergedKnowledge,
  rewriteTagContractOnly,
  stripMergedKnowledge,
} from '@/core/knowledge-task';
import {
  analysisEnd,
  renderExistingTable,
  computeChatFingerprint,
  shouldAutoAnalyzeNow,
} from '@/core/knowledge-report';
import { waitForHostIdle } from '@/core/host-generation';
import { calcRegexDepth } from '@/core/history-window';
import { appendRuntimeLineTo } from '@/core/runtime-line';
import { matchOptionToEntry, prepareMatchSignals } from '@/core/option-attribution';
import { parseOptions, STRIP_REASONING_TAGS_RE, stripTrailingCommas } from '@/core/option-parse';
import { getExternalSummary } from '@/core/memory-summary-bridge';
import { getExternalStructuredBook } from '@/core/structured-memory-bridge';
import { renderWorldInfoContent } from '@/core/ejs-bridge';
import { useChatSettingsStore } from '@/store/chat-settings';
import { useGlobalSettingsStore } from '@/store/global-settings';
import { usePoolSelectorStore } from '@/store/pool-selector';
import {
  getMessageSwipeId,
  getMessageChoiceData,
  captureLayerIdentity,
  isSameLayerIdentity,
  type ChoiceGeneration,
  type ChoiceOption,
} from '@/core/options-store';
import { recordOptionsGenerated, NONE_SCOPE } from '@/core/stats';
import type {
  ChatSettings,
  PoolConfig,
  PoolEntry,
  PromptModule,
  WIBookMode,
  WorldInfoGlobalSettings,
  ContextMode,
} from '@/type/settings';
import { DEFAULT_MODULES, GenerationSettings, OPTION_MATCH_THRESHOLD } from '@/type/settings';
// re-export 供润色链路复用（enrich-input 不重复 import 类型来源）
export type { PromptModule };

type GenerateTarget = { messageId: number; swipeId: number };

export const generatorState = reactive({
  loading: false,
  generationId: null as string | null,
  /** 本次生成是否走了「知识边界合并请求」：在途期间独立分析要挂起，
   *  否则两次请求争同一个修订号，后到者被守卫丢弃、白耗一次上下文。 */
  mergeActive: false,
});

// 取消标志：模块级单例。generateOptions 串行（generatorState.loading 守卫互斥），
// cancelGeneration 触发 genController.abort() 使在途 await 立即 reject → finally 紧随复位，
// 故新一次生成启动时旧生成的 finally 必已完成，共享布尔无实际竞态。
let cancelled = false;
let genController: AbortController | null = null;

/** 最近一次行动选项生成成功的时间戳（0 = 从未成功过）。
 *  新手引导用它检测"用户已成功生成过第一组选项"，仅在 generateOptions 成功路径置位 */
export const lastOptionsGeneratedAt = ref(0);

/** 最近一次 buildMessages 的完整产物（调试用），DebugSettings 渲染；undefined = 尚未生成过。 */
export const lastBuildMessages = ref<ChatMsg[] | undefined>(undefined);

/** 最近一次知识边界注入的统计（调试用）：注入了哪些条目、多少条因预算省略。
 *  undefined = 本轮未注入（功能关闭 / 报告为空 / 合并模式改由合并任务带表）。 */
export const lastKnowledgeInjection = ref<
  | {
      chosen: { id: string; topic: string; status: string }[];
      omitted: number;
      usedChars: number;
      total: number;
    }
  | undefined
>(undefined);

/** 世界书构建计数（调试用）：builds = 真正扫过世界书的次数，hits = 命中缓存的次数。
 *  正常一轮回复应当 builds=1、hits≤1（选项生成与知识分析共用同一份分桶）。 */
export const wiStats = reactive({ builds: 0, hits: 0 });

/** 最近一次生成的上下文概览（调试页展示）：哪些开关生效、请求怎么发的。 */
export const lastGenerationContext = ref<
  | {
      promptSource: 'extension' | 'st_preset';
      knowledgeMerge: boolean;
      knowledgeInjected: boolean;
      knowledgeStale: boolean;
      samplingMaxTokens?: number;
      postProcessing?: string;
      scriptLayer: string;
    }
  | undefined
>(undefined);

/** 最近一次去重报告（调试用），DebugSettings 渲染；undefined = 尚未生成过或去重未启用。 */
export const lastDedupReport = ref<
  | {
      dropped: number;
      refilled: boolean;
      details: { candidate: string; reason: 'title' | 'jaccard'; matchedRef: string; score?: number }[];
      threshold: number;
      refs: string[];
    }
  | undefined
>(undefined);

// resolveCount 抽到纯模块 @/core/resolve-count（可单测兜底）；此处 re-export 保
// 持既有 import { resolveCount } from './generator' 调用点（enrich-input 等）零改动
export { resolveCount };

export { resolveCustomApi };

/**
 * 解析世界书参与范围（全局排除 + 聊天排除 + 数据库开关 + 数据库目标书强制排除/启用）。
 * 供 generateOptions / enrichUserInput 共用，避免两处漂移。
 */
export async function resolveWIParticipation(
  gwi: WorldInfoGlobalSettings,
  cwi: ChatSettings['world_info'],
): Promise<{ allExcl: string[]; enabled: string[] }> {
  const gs = useGlobalSettingsStore();
  const allExcl = [...new Set([...gwi.global_excluded_books, ...cwi.excluded_books])];
  const enabled = [...cwi.enabled_books];

  const book = getExternalStructuredBook();
  if (book) {
    if (gs.settings.prompt_rules.shujuku_enabled) {
      // 开关 ON：确保该书参与。仅 push 进 enabled 不够——applyWIExcl 是「排除优先于启用」，
      // 用户在全局/聊天排除过该书时「确保参与」会被静默覆盖（注释承诺落空）。桥接书是
      // 扩展自管工作书，参与开关 ON 即参与意图的权威表达，从排除集剔除。残余：聊天侧
      // book_entry_modes 把该书设为 off 时仍会被排除（applyWIExcl 内计算，此处够不到），
      // 属显式 off 档语义，视为用户明确意愿。
      if (!enabled.includes(book)) enabled.push(book);
      const exclIdx = allExcl.indexOf(book);
      if (exclIdx !== -1) allExcl.splice(exclIdx, 1);
    } else {
      // 开关 OFF：排除该书，除非它是角色卡主世界书（避免误杀主书）
      const ch = getStCharacter(this_chid);
      const primary = String(ch?.data?.extensions?.world ?? '').trim();
      if (book !== primary) allExcl.push(book);
    }
  }

  return { allExcl, enabled };
}

export type Ctx = {
  count: number;
  pinnedCount: number;
  pinned: string;
  poolSelected: string;
  input: string;
  minChars: number;
  maxChars: number;
  enrichPersonStyle: string;
  optionPerson: string;
  enrichPerson: string;
  prevOptions: string;
};

/** 只替换本插件定义的运行时占位符；酒馆宏交给宿主的 substituteParams 处理。 */
const sub = (t: string, c: Ctx) =>
  t
    .replaceAll('{{count}}', String(c.count))
    .replaceAll('{{pinned_count}}', String(c.pinnedCount))
    .replaceAll('{{count_minus_1}}', String(Math.max(0, c.count - 1)))
    .replaceAll('{{pinned}}', c.pinned)
    .replaceAll('{{pool_selected}}', c.poolSelected)
    .replaceAll('{{input}}', c.input)
    .replaceAll('{{min_chars}}', String(c.minChars))
    .replaceAll('{{max_chars}}', String(c.maxChars))
    .replaceAll('{{enrich_person_style}}', c.enrichPersonStyle)
    .replaceAll('{{option_person}}', c.optionPerson)
    .replaceAll('{{enrich_person}}', c.enrichPerson)
    .replaceAll('{{prev_options}}', c.prevOptions);

/** 消息构建产物：消息数组 + 任务消息锚点。
 *
 *  任务消息 = 承担最终指令的那条 user 消息（扩展模式的 option_task / enrich_prompt，
 *  预设模式的内置任务 user）。知识边界注入、骰式行、合并任务都要落在它附近；
 *  靠「最后一条 user」猜会在 option_task 被禁用/重排时插进聊天历史中间。 */
export type BuiltMessages = {
  messages: ChatMsg[];
  taskUser: ChatMsg | null;
};

export const buildMessages = async (
  modules: PromptModule[],
  ctx: Ctx,
  contextRounds: number,
  isEnrich = false,
  /** 合并知识边界：把提示词里「只许 thinking + options 两个标签」的写法改写成三块。
   *  不整段跳过模块——system_prompt / core_rules 里有必需的规则，删掉会丢约束。 */
  adaptForMerge = false,
  /** 已构建好的世界书分桶（必传：构建要走 buildWICached 的缓存/排他窗口/主生成闸门，
   *  自行构建会绕过它们——EJS（setvar 等副作用）会双跑一轮）。 */
  wiBuckets: WIBuckets | null,
): Promise<BuiltMessages> => {
  const gs = useGlobalSettingsStore();
  const pr = gs.settings.prompt_rules;
  const augmentedCtx: Ctx = {
    ...ctx,
    minChars: isEnrich ? pr.enrich_min_chars : pr.option_min_chars,
    maxChars: isEnrich ? pr.enrich_max_chars : pr.option_max_chars,
    enrichPersonStyle:
      pr.enrich_person_style || (pr.enrich_person ? `统一使用${pr.enrich_person} {{user}} 为主语` : ''),
    optionPerson: pr.option_person || '第三人称',
    enrichPerson: pr.enrich_person || '第三人称',
  };
  const msgs: ChatMsg[] = [];
  // 世界书分桶由调用方构建并传入（buildWICached）：没有启用任何世界书相关模块时调用方传 null，
  // 省一次 getWorldInfoPrompt + EJS 渲染
  // 记忆摘要的正文边界（窗口首楼原始下标），模块循环前算一次——摘要模块在用户可调序的
  // 模块列表里，可能在 chat_history 之前渲染，不能依赖后者先算好
  const histStart = historyWindowStart(contextRounds);

  const sorted = [...modules].sort((a, b) => a.order - b.order);
  /** 任务消息引用：option_task / enrich_prompt 走 default 分支，这里登记 */
  let taskUser: ChatMsg | null = null;

  for (const mod of sorted) {
    if (!mod.enabled) continue;
    if (isEnrich && mod.option_only) continue;
    // 合并模式：整条丢弃纯输出格式指令（见 knowledge-task.MERGE_DROPPED_MODULE_IDS），
    // 其余模块改写「两个标签」口径
    if (adaptForMerge && isModuleDroppedByMerge(mod.id)) continue;
    const modContent =
      adaptForMerge && needsMergeAdaptation(mod.content) ? adaptPromptForMerge(mod.content) : mod.content;

    switch (mod.id) {
      case 'system_prompt': {
        const content = substituteParams(sub(modContent, augmentedCtx));
        if (content) msgs.push({ role: mod.role, content });
        break;
      }
      case 'world_info_before': {
        if (wiBuckets) {
          const merged = [wiBuckets.before, wiBuckets.anBefore, wiBuckets.em].filter(Boolean).join('\n\n');
          if (merged) msgs.push({ role: 'system', content: merged });
        }
        break;
      }
      case 'persona_description': {
        const personaDesc = power_user?.persona_description;
        if (personaDesc) {
          msgs.push({
            role: 'system',
            content: `<user_persona>\n以下是用户本人（用户=主角=user）的人物设定：\n${substituteParams(personaDesc)}\n</user_persona>`,
          });
        }
        break;
      }
      case 'char_description': {
        const ch = getStCharacter(this_chid);
        const desc = readCharacterFields(ch).description;
        if (desc) msgs.push({ role: 'system', content: substituteParams(desc) });
        break;
      }
      case 'char_personality': {
        const ch = getStCharacter(this_chid);
        const personality = readCharacterFields(ch).personality;
        if (personality) msgs.push({ role: 'system', content: substituteParams(personality) });
        break;
      }
      case 'char_scenario': {
        const ch = getStCharacter(this_chid);
        const scenario = readCharacterFields(ch).scenario;
        if (scenario) msgs.push({ role: 'system', content: substituteParams(scenario) });
        break;
      }
      case 'world_info_after': {
        if (wiBuckets) {
          // 深度条目不再塞此桶末尾、也不再织入历史中段（会与对白交织污染 <history>），
          // 改按 depth 分组迁到 <history> 标签外——见 wi_depth_before/after 两个 marker
          const merged = [wiBuckets.after, wiBuckets.anAfter].filter(Boolean).join('\n\n');
          if (merged) msgs.push({ role: 'system', content: merged });
        }
        break;
      }
      case 'chat_history': {
        // 保持原始 user/assistant 角色（buildChatHistory 内已强制，v69 起无预填充开关可切换）；
        // 世界书深度条目不再织入此数组，改由 wi_depth_before/after 在聊天历史外注入
        const history = buildChatHistory(contextRounds);
        for (const m of history) msgs.push(m);
        break;
      }
      case 'wi_depth_before': {
        // depth ≥ 3 的世界书 atDepth 条目，注入 </reference> 与聊天历史之间（深、背景）
        if (wiBuckets && wiBuckets.depthBefore) msgs.push({ role: 'system', content: wiBuckets.depthBefore });
        break;
      }
      case 'wi_depth_after': {
        // depth ≤ 2（D0/D1/D2）的世界书 atDepth 条目，注入聊天历史之后（浅、贴近生成点）
        if (wiBuckets && wiBuckets.depthAfter) msgs.push({ role: 'system', content: wiBuckets.depthAfter });
        break;
      }
      case 'baibai_summary': {
        if (!gs.settings.prompt_rules.baibai_enabled) break;
        const text = getExternalSummary(histStart);
        if (text) {
          // 包装文案单一来源在 preset-task.ts（预设模式附加消息共用，防两处漂移）
          msgs.push({ role: 'system', content: renderMemorySummaryContent(text) });
        }
        break;
      }

      case 'core_rules': {
        // core_rules 单一来源：直接发模块自己的 content（经占位符替换）。
        // 以前按隐藏字段动态拼装，造成"编辑器显示 ≠ 实际发送"的双来源矛盾；
        // 该路径已整体删除，现在编辑器内容就是发送给 AI 的内容。
        const content = substituteParams(sub(modContent, augmentedCtx));
        if (content) msgs.push({ role: mod.role, content });
        break;
      }
      case 'thinking_prompt': {
        const content = substituteParams(sub(modContent, augmentedCtx));
        if (content) msgs.push({ role: mod.role, content });
        break;
      }
      case 'assistant_thinking': {
        // 合并模式已在循环开头按 isModuleSuppressedByMerge 跳过，这里正常渲染
        const content = substituteParams(sub(modContent, augmentedCtx));
        if (content) msgs.push({ role: mod.role, content });
        break;
      }
      default: {
        // v69：模块一律按其自身 role 发送（assistant_ack/assistant_thinking/enrich_assistant
        // 不再特殊处理，预填充开关已移除）。想用预填充把模块角色改为 assistant 即可。
        const content = substituteParams(sub(modContent, augmentedCtx));
        if (content) {
          const msg: ChatMsg = { role: mod.role, content };
          msgs.push(msg);
          // 任务模块（option_task / enrich_prompt）= 承担最终指令的那条 user 消息：
          // 知识边界块、骰式行、合并任务都以它为锚点，避免插进聊天历史中间
          if (mod.role === 'user' && (mod.id === 'option_task' || mod.id === 'enrich_prompt')) {
            taskUser = msg;
          }
        }
        break;
      }
    }
  }

  // 合并相邻同 role 消息，避免连续多个 system/user/assistant。
  // user 消息不互相合并（审计 A5）：聊天历史末条 user 与 option_task/enrich_prompt
  // 同为 user 时会把「生成任务」混进历史正文——user 角色消息在提示词里代表独立的输入
  // 边界，合并会模糊"这是用户说的话"还是"这是任务指令"；system/assistant 相邻（多为
  // 内置模块拼接）仍合并以减少首尾噪音
  // 合并时保留原对象引用（不复制）：任务消息锚点靠引用定位，复制会丢
  const merged: ChatMsg[] = [];
  for (const msg of msgs) {
    const last = merged[merged.length - 1];
    if (last && last.role === msg.role && msg.role !== 'user') {
      last.content = last.content + '\n\n' + msg.content;
    } else {
      merged.push(msg);
    }
  }
  lastBuildMessages.value = structuredClone(merged);
  return { messages: merged, taskUser };
};

/** 预设模式下由本扩展承担的槽位内容：预设决定"这些资料放在哪、什么顺序"，
 *  内容由本扩展按当前场景实时取（与酒馆主生成同源：世界书/历史/角色卡/persona）。 */
const buildPresetSlots = async (
  contextRounds: number,
  /** 已构建好的世界书分桶（必传，理由同 buildMessages）。 */
  wiBuckets: WIBuckets | null,
): Promise<{ slots: PresetSlotContents; depthInjections: InChatInjection[] }> => {
  const ch = getStCharacter(this_chid);
  const fields = readCharacterFields(ch);
  const personaDesc = power_user?.persona_description ?? '';
  // 示例对话：角色卡 mes_example 按 <START> 切分为多段示例，与酒馆 dialogueExamples 槽位同源。
  // 内容为空时槽位整体不产生消息（由 buildPresetMessages 的 pushContent 兜底）。
  const rawExamples = String((ch as { mes_example?: string } | undefined)?.mes_example ?? '');
  const examples = rawExamples
    .split(/<START>/i)
    .map(s => s.trim())
    .filter(Boolean)
    .join('\n\n');
  // 世界书深度条目（atDepth）没有对应的预设槽位——预设只声明 before/after 两处。
  // 不额外注入会让用户在「世界书」页配置的深度条目在预设模式下静默消失，
  // 故按现有分桶（D0-D2 贴近生成点 / D3+ 靠前）作为额外深度注入补进历史块。
  const depthInjections: InChatInjection[] = [];
  if (wiBuckets?.depthAfter) {
    depthInjections.push({ depth: 0, order: 100, role: 'system', content: wiBuckets.depthAfter });
  }
  if (wiBuckets?.depthBefore) {
    depthInjections.push({ depth: 4, order: 100, role: 'system', content: wiBuckets.depthBefore });
  }
  return {
    slots: {
      worldInfoBefore: wiBuckets
        ? [wiBuckets.before, wiBuckets.anBefore, wiBuckets.em].filter(Boolean).join('\n\n')
        : '',
      worldInfoAfter: wiBuckets ? [wiBuckets.after, wiBuckets.anAfter].filter(Boolean).join('\n\n') : '',
      // 槽位内容不做宏替换：统一由 expandPresetMessages 的 substitute 处理（含预设自定义条目的宏），
      // 此处再替换一次会让含 {{...}} 字面量的角色描述被二次解释
      charDescription: fields.description ?? '',
      charPersonality: fields.personality ?? '',
      scenario: fields.scenario ?? '',
      personaDescription: personaDesc,
      dialogueExamples: examples,
      // 预设模式的历史不包 <current_scene>：预设里可能已有自己的场景锚定条目，
      // 再包一层会与预设风格冲突；当前场景由任务模块的说明行声明
      chatHistory: buildChatHistory(contextRounds, false),
    },
    depthInjections,
  };
};

/** 预设模式的任务区起手说明：压制预设"续写正文/扮演角色"的定位与本轮任务的冲突。 */
const PRESET_TASK_BRIDGE = `【本轮任务说明】以上是本次会话的背景资料与写作规则，请全部作为参考吸收；但本轮不续写正文、不扮演角色。本轮的具体任务与输出格式以下方内容为准（当前场景即最后一条对话消息）。`;

/** 合并模式下改写预设条目自身的输出标签契约。
 *
 *  预设是用户自己的叙事资料，里面常带「只输出 <thinking> 与 <options> 两个标签」这类
 *  格式约定；合并模式要额外输出 <knowledge_patch>，两者并存会让模型无所适从。
 *  rewriteTagContractOnly 只匹配已知的契约句式，未命中即原样返回，叙事内容不受影响。 */
const rewritePresetTagContract = (preset: StPresetSnapshot): StPresetSnapshot => ({
  ...preset,
  prompts: preset.prompts.map(p => {
    const content = String(p.content ?? '');
    if (!content.includes('<options>')) return p;
    return { ...p, content: rewriteTagContractOnly(content) };
  }),
});

/** 预设模式的组装：**只用酒馆预设 + 内置任务指令，完全不读本扩展的提示词模块**。
 *  预设提供叙事上下文（世界观/文风/角色扮演规则），本扩展只补一份自包含的任务契约
 *  （输出格式 <options> JSON、防全知、难度标注、条目池素材）——二者职责分离、互不糅合。
 *  任务指令是内置常量（preset-task.ts），与用户的模块配置彻底解耦：预设模式下改提示词页
 *  的模块不产生任何效果（UI 已明示），这是刻意的设计而非缺陷。 */
export const buildPresetModeMessages = async (
  ctx: Ctx,
  contextRounds: number,
  preset: StPresetSnapshot,
  isEnrich = false,
  /** 合并知识边界：放宽标签契约，允许额外的 <knowledge_patch> 块。 */
  allowKnowledgePatch = false,
  /** 已构建好的世界书分桶（必传，理由同 buildMessages）。 */
  wiBuckets: WIBuckets | null,
): Promise<BuiltMessages> => {
  const { slots, depthInjections } = await buildPresetSlots(contextRounds, wiBuckets);
  const gs = useGlobalSettingsStore();
  const pr = gs.settings.prompt_rules;
  // 记忆摘要（预设模式补缺）：外部记忆系统把摘要注入酒馆正文管线（setExtensionPrompt），
  // 本扩展副 API 直连看不到那条通道——预设模式又不读模块管线，不开此口摘要会静默缺席。
  // 走深度注入、depth = 历史条数 → 落在历史块最前端（最旧端），时间线 [旧事件摘要] → [可见对话]，
  // 对齐扩展模式摘要模块在 chat_history 之前的既有位置——此前末尾追加会把「已离开上下文的
  // 旧事件」摆到比全部对话更新的位置，时间线反了。包装同源（preset-task.ts）。
  let summaryMsg: ChatMsg | null = null;
  if (pr.baibai_enabled) {
    const summary = getExternalSummary(historyWindowStart(contextRounds));
    if (summary) {
      summaryMsg = { role: 'system', content: renderMemorySummaryContent(summary) };
      depthInjections.push({
        depth: slots.chatHistory.filter(m => m.content?.trim()).length,
        order: 100,
        role: 'system',
        content: summaryMsg.content,
      });
    }
  }
  // 合并模式：预设条目自身可能带输出格式契约（如「只输出 <thinking> 与 <options> 两个标签」），
  // 与合并任务的三标签口径直接冲突。只改契约句，叙事内容一字不动。
  const presetForBuild = allowKnowledgePatch ? rewritePresetTagContract(preset) : preset;
  const presetMsgs = expandPresetMessages(presetForBuild, slots, {
    generationType: 'normal',
    substitute: text => substituteParams(text),
    extraInjections: depthInjections,
    // 插件侧覆盖层：不改酒馆预设文件的前提下禁用/替换预设条目（PromptEditor「预设条目」区块）
    overrides: gs.settings.st_preset_overrides,
    // 覆盖层按预设名隔离：新键 `预设名::条目id`，旧键仍作全局回退
    presetName: preset.name,
  });
  const msgs: ChatMsg[] = [...presetMsgs];
  // 兜底：深度注入落在历史块内部，历史块为空或预设缺 chatHistory 槽位时注入被整体丢弃——
  // 此时退回末尾追加，守住「不静默缺席」底线；按自有包装标签检测，正常路径不会重复
  if (summaryMsg && !presetMsgs.some(m => m.content.includes(MEMORY_SUMMARY_TAG))) {
    msgs.push(summaryMsg);
  }

  // 任务区起手说明（紧跟预设内容，声明本轮性质）——压制预设"续写正文/扮演角色"的定位冲突
  if (presetMsgs.length) msgs.push({ role: 'system', content: PRESET_TASK_BRIDGE });

  // 内置任务指令（system 规则 + user 素材，口径与插件模块管线无关）
  const task = renderPresetTask(
    isEnrich ? 'enrich' : 'option',
    {
      count: ctx.count,
      pinned: ctx.pinned,
      poolSelected: ctx.poolSelected,
      input: ctx.input,
      minChars: isEnrich ? pr.enrich_min_chars : pr.option_min_chars,
      maxChars: isEnrich ? pr.enrich_max_chars : pr.option_max_chars,
      optionPerson: pr.option_person || '第三人称',
      enrichPerson: pr.enrich_person || '第三人称',
    },
    allowKnowledgePatch && !isEnrich,
  );
  // 内置任务里的 {{user}}/{{char}} 是酒馆宏；预设内容走 expandPresetMessages 的 substitute，
  // 任务指令是直接 push 的，必须在这里同样替换——否则模型看到字面量 {{user}}，
  // 指代规则「第一次写 {{user}} 的名字」也会落空。
  msgs.push({ role: 'system', content: substituteParams(task.system) });
  // 任务 user 消息 = 预设模式的任务锚点（知识块/骰式行/合并任务都落在它附近）
  const taskUser: ChatMsg = { role: 'user', content: substituteParams(task.user) };
  msgs.push(taskUser);

  // 合并相邻同 role 消息（user 不合并，理由同 buildMessages；保留原对象引用以便定位锚点）
  const merged: ChatMsg[] = [];
  for (const msg of msgs) {
    const last = merged[merged.length - 1];
    if (last && last.role === msg.role && msg.role !== 'user') {
      last.content = last.content + '\n\n' + msg.content;
    } else {
      merged.push(msg);
    }
  }
  lastBuildMessages.value = structuredClone(merged);
  return { messages: merged, taskUser };
};

/**
 * 本扩展聊天历史窗口首楼的原始下标（正文层起点）：与 buildChatHistory 同一套选取
 * （is_system 过滤 + rounds 截尾），供记忆摘要作 before 边界——摘要层 [0, start)
 * 与正文层 [start, 末尾) 顺序相接不重复，对齐「摘要+原生历史」两层记忆模型。
 * 两处窗口选取逻辑必须同步改。窗口为空（无可发正文）返回 -1。
 * mode 缺省读提示词页 context_mode；知识边界分析传自己的独立窗口设置
 * （不随提示词页联动——分析与出选项要的历史深度本来就不同）。
 * includeHidden=true（知识分析轮数模式专用）：隐藏楼也算剧情经历——酒馆的「隐藏」
 * 只承诺「不发给生成侧」，不承诺「剧情没发生过」；边界判定恰恰关心主角经历过什么。
 * 选项生成不得传 true（与主生成 coreChat 同口径）。
 * excludeLatest=true（知识分析「跳过最新一楼」专用）：窗口止于最后一条可见楼之前，最新
 * 可见楼（含其后的隐藏楼）视为未定稿（可能被重 roll 改写）。与指纹/过期判定共用
 * analysisEnd 的终点口径。
 */
export const historyWindowStart = (
  contextRounds: number,
  mode?: ContextMode,
  includeHidden = false,
  excludeLatest = false,
): number => {
  const ctx = window.SillyTavern?.getContext?.();
  const chatArr: any[] = ctx?.chat ?? [];
  const gs = useGlobalSettingsStore();
  const windowMode = mode ?? gs.settings.prompt_rules.context_mode;
  // 先按 analysisEnd 截到「最后一条可见楼之前」（跳过最新一楼，含其后的隐藏楼），
  // 再做可见性过滤与轮数截尾；与 buildChatHistory 共用同一个终点。
  const considered = chatArr.slice(0, analysisEnd(chatArr, excludeLatest));
  const pool = includeHidden ? considered : considered.filter((m: any) => !m.is_system);
  const msgs = windowMode === 'rounds' && contextRounds > 0 ? pool.slice(-contextRounds * 2) : pool;
  if (!msgs.length) return -1;
  return chatArr.indexOf(msgs[0]);
};

/**
 * 拉取聊天历史。wrapCurrentScene=true（默认）时把最后一条 assistant 消息包进 <current_scene>，
 * 让选项 AI 明确"当前场景"边界——选项是场景产物，需要这层锚定；预设模式等自带场景锚定
 * 的生成方传 false：预设里可能已有自己的场景条目，再包一层会风格冲突。
 *
 * startRawIndex > 0 时只保留该原始下标之后的消息（知识边界增量分析用）：旧事实已经在
 * 已有表/摘要里，只发上次分析之后的新消息即可。过滤发生在 rounds 截尾之后，depth 仍
 * 相对末尾计算，与生成侧口径一致。
 * mode 缺省读提示词页 context_mode（选项生成/润色/条目生成共用）；知识边界分析传
 * 自己的独立窗口设置——分析侧重看更长历史更稳，不该被出选项的近景窗口牵着走。
 * includeHidden=true（知识分析轮数模式专用）：隐藏楼也算剧情经历，不再被剔除——
 * 但酒馆正则的 depth 以「可见聊天」为基准，隐藏楼的 pos 仍按可见序编号，否则
 * minDepth/maxDepth 规则在两个链路切在不同楼层。选项生成不得传 true。
 * excludeLatest=true（知识分析「跳过最新一楼」专用）：正文止于最后一条可见楼之前，最新
 * 可见楼（含其后的隐藏楼）不发给分析模型；depth 仍按全量可见楼计算（与主生成同口径，
 * 同一楼层的 depth 不因分析截尾而漂移）。
 */
export const buildChatHistory = (
  contextRounds: number,
  wrapCurrentScene = true,
  startRawIndex = 0,
  mode?: ContextMode,
  includeHidden = false,
  excludeLatest = false,
): ChatMsg[] => {
  const ctx = window.SillyTavern?.getContext?.();
  const chatArr: any[] = ctx?.chat ?? [];
  const gs = useGlobalSettingsStore();
  const windowMode = mode ?? gs.settings.prompt_rules.context_mode;
  // 镜像 ST 主生成 coreChat：先剔除隐藏楼层（is_system），再按模式截尾。
  // visible_only：全量未隐藏消息；rounds：未隐藏消息的最后 N*2 条（隐藏楼层不再占轮数槽位，
  // 避免被截进 N*2 窗口后再丢弃导致实际发送轮数偏少）。
  // 原 `m.is_hidden` 过滤是死代码——酒馆原始 chat 对象无此字段，隐藏真实字段是 is_system。
  // includeHidden=true 时跳过剔除（隐藏楼占轮数槽位），visible 仍按可见序给 pos 编号。
  // 带原始下标是为了增量分析能在截尾后继续前移起点（不能先 slice 再 indexOf，重复文本会错位）。
  // pos = 该消息在「全部可见消息」中的位置：酒馆正则的 depth 以整段可见聊天为基准
  // （script.js:4445），轮数模式截尾后仍按全量算，才与主生成一致（见 history-window.ts）
  // excludeLatest 的截尾发生在轮数截尾之前：先划掉最新可见楼及其后的隐藏楼，再取
  // 最后 N*2 条——否则窗口会少一条（相当于轮数模式悄悄变短）。
  const end = analysisEnd(chatArr, excludeLatest);
  let visiblePos = 0;
  const visible = chatArr
    .map((m: any, index: number) => ({ m, index }))
    .filter(x => x.index < end)
    .filter(x => includeHidden || !x.m.is_system)
    .map(x => ({ ...x, pos: x.m.is_system ? -1 : visiblePos++ }));
  // depth 基准 = 全部可见楼数（不含 includeHidden 带入的隐藏楼），与酒馆主生成一致；
  // 跳过的只是末尾，前面楼层的 pos 不变，所以分析窗口里的 depth 与主生成完全相同。
  const visibleCount = chatArr.filter((m: any) => !m.is_system).length;
  const picked = windowMode === 'rounds' && contextRounds > 0 ? visible.slice(-contextRounds * 2) : visible;
  const pickedRaw = picked.filter(x => x.index >= startRawIndex);
  const msgs = pickedRaw.map(x => x.m);
  const rules = gs.sortedEnabledFilterRules;
  const h: ChatMsg[] = [];
  let lastAssistantIdx = -1;
  // 提取遍恒定先于 tag/regex 遍执行（顺序固定、与规则排列无关）：提取是"保留哪些"的负向语义，
  // 必须先把消息裁剪到只剩标签区间，之后现有 tag/regex 规则在裁剪结果上继续跑——
  // 这样"提取后再用标签过滤滤掉提取内容里的子标签"天然成立，且无提取规则的用户行为零变化
  const extractRules = rules.filter(r => r.type === 'extract');
  const total = msgs.length;
  for (let i = 0; i < total; i++) {
    const m = msgs[i];
    // 先过酒馆正则扩展的提示词侧处理——与主生成完全一致：promptOnly 正则按 minDepth/maxDepth
    // 限定作用楼层（"只保留最近 N 层"类脚本即靠此清空旧楼层），不应用则旧楼层全文直发 AI。
    // depth 必须传入，否则 minDepth/maxDepth 判定被整段跳过（engine.js:362）。不传 characterOverride，
    // 与主生成历史路径一致（script.js:4447）。清空后的空消息由下方 !content.trim() 整条丢弃。
    // 开关关闭时整体跳过酒馆正则（含 depth 限定脚本）——逃生舱：预设正则清空旧层 user 输入
    // 会让相邻 assistant 失去 user 分隔而"合并"，受此困扰的用户可关闭此开关只用本页过滤规则。
    const stRegexOn = gs.settings.filter_settings.st_regex_enabled;
    const placement = m.is_user ? regex_placement.USER_INPUT : regex_placement.AI_OUTPUT;
    // depth 按「全部可见消息」算（与酒馆主生成同口径），不按截尾后的窗口长度算：
    // 轮数模式下窗口只有 N*2 条，用窗口长度会把同一条消息的 depth 抬高，
    // minDepth/maxDepth 限定的正则会在两个链路里切在不同楼层。
    // includeHidden 时基准仍是可见楼数（visibleCount），隐藏楼 pos=-1（不占可见序）：
    // 酒馆正则按可见楼定位，隐藏楼没有稳定的 depth 含义，-1 经 Math.max 落在「最旧」档，
    // 与主生成跳过它们的事实不冲突（主生成根本不发送隐藏楼）。
    const regexDepth = calcRegexDepth(visibleCount, pickedRaw[i].pos);
    let content = stRegexOn
      ? getRegexedString(String(m.mes ?? ''), placement, { isPrompt: true, depth: regexDepth })
      : String(m.mes ?? '');
    if (!content) continue;
    // 标签提取只作用于 AI 输出（assistant）：user 输入多为纯文本/对白，不含待提取的结构化
    // 标签区间，对其执行 extract 会因无目标标签而整条丢弃，致用户发送内容从提示词消失。
    // tag/regex 过滤仍对所有消息（含 user）生效——删除语义不整条丢，保留原行为
    const isUser = m.role === 'user' || m.is_user;
    if (!isUser && extractRules.length > 0) {
      content = extractTagContents(content, extractRules);
      // 没有任何目标标签 → 该消息没有可保留的内容，整条丢弃（与"过滤后为空丢弃"一致）
      if (!content.trim()) continue;
    }
    for (const rule of rules) {
      try {
        if (rule.type === 'extract') continue; // 已由提取遍整段处理
        if (rule.type === 'tag') {
          if (!rule.start && !rule.end) continue;
          const startPat = rule.start ? escapeRegExp(rule.start) : '';
          const endPat = rule.end ? escapeRegExp(rule.end) : '';
          // 仅标签头：从起始标签匹配到字符串末尾；仅标签尾：从开头匹配到结束标签；两者都有：匹配标签对
          const body = rule.start ? (rule.end ? '[\\s\\S]*?' : '[\\s\\S]*') : '[\\s\\S]*?';
          const re = new RegExp(startPat + body + endPat, 'g');
          content = content.replace(re, '');
        } else {
          if (!rule.pattern) continue;
          // replace 为空串时即"整段删除"；导入 ST 正则时承载其 replaceString（如 $1 保留内容去标签壳）
          content = content.replace(new RegExp(rule.pattern, 'gs'), rule.replace ?? '');
        }
      } catch {
        console.warn('[choice] 无效过滤规则:', rule);
      }
    }
    if (!content.trim()) continue;
    // 保持原始 user/assistant 角色：实测统一 system 后模型不适应历史语境，
    // 恢复按消息来源区分角色。lastAssistantIdx 仍用 isUser 追踪最后一条 AI 楼层，
    // 用于下方 <current_scene> 包裹——与 role 字段解耦，改 role 不影响锚定逻辑
    h.push({ role: isUser ? 'user' : 'assistant', content });
    if (!isUser) lastAssistantIdx = h.length - 1;
  }
  // 将最后一条 assistant 消息用 <current_scene> 包裹，让 AI 明确识别"当前场景"边界，
  // 避免在长对话中注意力被稀释到更早的剧情。回退到 h 最后一条（无 assistant 时）。
  // wrapCurrentScene=false（预设模式等自带场景锚定的生成方）跳过包裹，见函数头注释
  if (wrapCurrentScene && h.length > 0) {
    const wrapIdx = lastAssistantIdx >= 0 ? lastAssistantIdx : h.length - 1;
    h[wrapIdx].content = `<current_scene>\n${h[wrapIdx].content}\n</current_scene>`;
  }

  return h;
};

// 将标签头/尾按字面量转义，避免 <思考>、[小剧场] 等含正则特殊字符的标签被误解析
const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// 标签提取：收集所有 extract 规则的 <标签>…</标签> 字面量区间（并集，含标签壳），按原文
// 顺序拼接保留、舍弃其余。为什么不用逐规则 replace 实现：提取是负向语义（保留命中的、
// 删除没命中的），逐规则独立 replace 会互相吃掉对方尚未处理的匹配区间，多标签并集无法表达。
// lazy（*?）配对与现有 tag 删除规则一致；同名标签嵌套/畸形交错属边角输入，重叠区间只保留
// 最先命中的完整对，不重复输出
const extractTagContents = (content: string, rules: Array<{ tag_name: string }>): string => {
  const ranges: Array<[number, number]> = [];
  for (const rule of rules) {
    const name = rule.tag_name.trim();
    if (!name) continue;
    const re = new RegExp(escapeRegExp(`<${name}>`) + '[\\s\\S]*?' + escapeRegExp(`</${name}>`), 'g');
    for (const match of content.matchAll(re)) {
      ranges.push([match.index ?? 0, (match.index ?? 0) + match[0].length]);
    }
  }
  if (ranges.length === 0) return '';
  ranges.sort((a, b) => a[0] - b[0] || b[1] - a[1]);
  let out = '';
  let keptEnd = -1;
  for (const [start, end] of ranges) {
    if (start < keptEnd) continue;
    out += content.slice(start, end);
    keptEnd = end;
  }
  return out;
};

export type WIBuckets = {
  before: string;
  after: string;
  anBefore: string;
  anAfter: string;
  em: string;
  /** atDepth 世界书条目，按深度阈值分两组、各自按 depth 降序拼接、统一 system 注入：
   *  depth ≤ WI_DEPTH_AFTER_MAXDEPTH（0/1/2）→ depthAfter，注入 </history> 之后（浅、贴近生成点）；
   *  depth ≥ 阈值+1 → depthBefore，注入 <history> 之前（深、背景）。不再织入历史中段，
   *  保持 <history> 纯对白，避免世界书与正文交织污染历史内容。 */
  depthBefore: string;
  depthAfter: string;
};

/** depth ≤ 此值的世界书深度条目注入 </history> 之后（浅、贴近生成点）；> 此值注入 <history> 之前（深、背景）。
 *  取 2：D0/D1/D2 归"历史后"，D3+ 归"历史前"（用户指定）。 */
const WI_DEPTH_AFTER_MAXDEPTH = 2;

/** 对 buckets 的 7 个 content 字段并行展宏 + 执行 EJS（开关由调用方判断）。
 *  纯提取自 buildWI 的渲染回填块；返回新对象，原 buckets 不被原地改写以保持纯函数性。
 *  renderWorldInfoContent 内部对无 <% 的纯文本短路、未装提示词模板插件时降级为只展宏 */
const renderWIBuckets = async (buckets: WIBuckets): Promise<WIBuckets> => {
  const [before, after, anBefore, anAfter, em, depthBefore, depthAfter] = await Promise.all([
    renderWorldInfoContent(buckets.before),
    renderWorldInfoContent(buckets.after),
    renderWorldInfoContent(buckets.anBefore),
    renderWorldInfoContent(buckets.anAfter),
    renderWorldInfoContent(buckets.em),
    renderWorldInfoContent(buckets.depthBefore),
    renderWorldInfoContent(buckets.depthAfter),
  ]);
  return { before, after, anBefore, anAfter, em, depthBefore, depthAfter };
};

export const buildWI = async (): Promise<WIBuckets> => {
  const gs = useGlobalSettingsStore();
  const empty: WIBuckets = {
    before: '',
    after: '',
    anBefore: '',
    anAfter: '',
    em: '',
    depthBefore: '',
    depthAfter: '',
  };
  try {
    const ctx = window.SillyTavern?.getContext?.();
    const chatArr: any[] = ctx?.chat ?? [];
    // getWorldInfoPrompt 要求 chat 为倒序（最新消息在前），与 ST 主生成 script.js
    // 中 .reverse() 保持一致。不倒序会导致 WorldInfoBuffer 把最旧消息当作最新层扫描，
    // 绿灯关键词匹配的是旧上下文而非当前层。
    // 过滤 is_system：主生成喂给 checkWorldInfo 的是 coreChat（已剔除隐藏楼层），choice 此前
    // 喂全量 chat 会让隐藏楼层里的关键词多触发绿灯记忆条目，与主生成激活范围不一致。
    const chatStrings = chatArr
      .filter((m: any) => !m.is_system)
      .map((m: any) => m?.mes ?? '')
      .reverse();
    const ch = getStCharacter(this_chid);
    // 角色字段走 readCharacterFields（V2 缺失时兜底顶层 V1）：直读 ch.data.* 会让 V1/浅卡
    // 在这里看到空串——WI 关键词激活扫描拿不到角色描述，而 char_description 等提示词模块
    // 却能（readCharacterFields 兜底），同一次生成两套口径。
    const charFields = readCharacterFields(ch);

    // 世界书预算 = world_info_budget(%) × maxContext。ST 主生成用 ctx.maxContext(如 8192) 算预算，
    // 但行动选项是独立 API 调用，沿用 8192 会让角色世界书的大条目先耗尽预算，
    // 导致额外启用的世界书 constant 条目在预算检查阶段被丢弃（"budget of N reached"）。
    // 这里放宽到较大上下文估算值，使预算不再成为额外世界书条目的瓶颈。
    // 世界书预算 = 该值 × 酒馆 world_info_budget%。可配（见 WorldInfoGlobalSettings.scan_max_context）：
    // 默认放宽到 128000，避免沿用主生成的 8k 上下文把额外启用的 constant 条目挤掉。
    const maxCtx = gs.settings.world_info.scan_max_context || 128000;

    const result = await getWorldInfoPrompt(chatStrings, maxCtx, false, {
      trigger: 'normal',
      personaDescription: power_user?.persona_description ?? '',
      characterDescription: charFields.description ?? '',
      characterPersonality: charFields.personality ?? '',
      characterDepthPrompt: ch?.data?.extensions?.depth_prompt?.prompt ?? '',
      scenario: charFields.scenario ?? '',
      creatorNotes: ch?.data?.creator_notes ?? '',
    });

    // worldInfoDepth 结构 = [{depth, entries: string[]}]（world-info.js:5121-5125 已核实）。
    // 同 depth+role 的多条目 ST 已 unshift 合并进同一组，组内按 \n 拼接即可。v38 起不再
    // 织入历史中段：按 WI_DEPTH_AFTER_MAXDEPTH 分两组，各自按 depth 降序（深者在前 / D2→D0
    // 在末，使 D0 最贴近生成点）、组间 \n\n 拼成单串，注入时统一 system（条目原 role 不保留）
    const allDepth = (result.worldInfoDepth ?? [])
      .map((d: any) => ({
        depth: typeof d?.depth === 'number' ? d.depth : 0,
        content: (d?.entries ?? []).filter(Boolean).join('\n'),
      }))
      .filter(e => e.content);
    const byDepthDesc = (a: { depth: number }, b: { depth: number }) => b.depth - a.depth;
    const buckets: WIBuckets = {
      before: result.worldInfoBefore ?? '',
      after: result.worldInfoAfter ?? '',
      anBefore: (result.anBefore ?? []).join('\n'),
      anAfter: (result.anAfter ?? []).join('\n'),
      em: (result.worldInfoExamples ?? [])
        .map((e: any) => e?.content ?? '')
        .filter(Boolean)
        .join('\n'),
      depthBefore: allDepth
        .filter(e => e.depth > WI_DEPTH_AFTER_MAXDEPTH)
        .sort(byDepthDesc)
        .map(e => e.content)
        .join('\n\n'),
      depthAfter: allDepth
        .filter(e => e.depth <= WI_DEPTH_AFTER_MAXDEPTH)
        .sort(byDepthDesc)
        .map(e => e.content)
        .join('\n\n'),
    };

    // EJS 渲染后处理（开关开时）：对 buckets 各 content 展宏 + 执行提示词模板插件的 <% %>。
    // 零侵入——getWorldInfoPrompt/分桶逻辑不碰；未装插件时 renderWorldInfoContent 内部
    // 降级为只展宏（<% 原样保留），不比现状差。depthBefore/depthAfter 已是单串，并入同一轮
    // Promise.all 渲染回填即可（迁出历史后注入逻辑对渲染结果无感）
    if (gs.settings.world_info.render_world_info_ejs) {
      Object.assign(buckets, await renderWIBuckets(buckets));
    }

    return buckets;
  } catch (err) {
    console.error('[Choice] buildWI failed', err);
    return empty;
  }
};

type Restore = { restore: () => void } | null;

/** 世界书注入的临时改写（选项/润色两条生成链路共用）：
 *  1. 书级：临时重写 selected_world_info（移除排除书/off 模式书、追加启用书），并按需清空角色绑定书，
 *     restore 恢复；
 *  2. 条目级：force/custom 模式下经 Map.prototype.get.call 取 worldInfoCache 缓存原始引用，
 *     临时变异条目 disable 标志，restore 逐条还原——checkWorldInfo 对 disable==true 的条目跳过
 *     （world-info.js:4689），变异即控制注入。
 *  处理范围 = 生成时 ST 实际会读取的所有"活动书"：selected_world_info（getGlobalLore，world-info.js:4415）、
 *  角色绑定书 character.data.extensions.world（getCharacterLore，:4363）、聊天绑定书
 *  chat_metadata[METADATA_KEY]（getChatLore，:4432，原生聊天世界书）、enabled_books（用户显式启用）。
 *  此前只遍历 enabled_books，导致在角色绑定书 / 全局选中书 / 聊天绑定书上设置的 off/force/custom
 *  与逐条覆盖被静默忽略（"整本关了仍注入"即此因），现已扩到全集。
 *  四态语义：off=整本并入临时排除（等价"条目全关"）；follow=酒馆原生 disable（覆盖不生效，切换模式即
 *  脱离自定义）；force=全部条目 disable=false；custom=按 book_entry_overrides 逐条生效（快照未覆盖的
 *  条目保持酒馆原状）。异步原因：loadWorldInfo 未命中缓存时会 fetch，条目变异必须在 getWorldInfoPrompt
 *  之前完成，故调用方需 await 本函数。 */
export const applyWIExcl = async (
  excl: string[],
  enabled: string[],
  bookModes?: Record<string, WIBookMode>,
  bookEntryOverrides?: Record<string, Record<string, boolean>>,
): Promise<Restore> => {
  const saved = [...(selected_world_info ?? [])];
  const modes = bookModes ?? {};
  const modeOf = (name: string): WIBookMode => modes[name] ?? 'follow';

  // 处理范围 = ST 生成时实际读取的全部活动书（见上方 JSDoc 出处）。
  // 角色绑定书 / 聊天绑定书不在 enabled_books 里，旧实现只遍历 enabled_books 才是 bug 根源。
  const ch = getStCharacter(this_chid);
  const cw = ch?.data?.extensions?.world;
  // 聊天绑定书：原生世界书面板的"聊天世界书"按钮绑定（chat_metadata[METADATA_KEY]，METADATA_KEY='world_info'）。
  // getChatLore（world-info.js:4432）直接读此键，不在 selected_world_info 中，故需单独纳入处理范围。
  const chatBook = typeof chat_metadata?.[METADATA_KEY] === 'string' ? chat_metadata[METADATA_KEY] : '';
  const processSet = new Set<string>([...saved, ...enabled, ...(cw ? [cw] : []), ...(chatBook ? [chatBook] : [])]);

  // off 模式书并入临时排除：整本不注入（等价"条目全关"的生成结果，且无需条目级变异）。
  // 覆盖全集，不再只筛 enabled_books——否则角色/全局书的 off 模式形同虚设。
  const offBooks = [...processSet].filter(name => modeOf(name) === 'off');
  const allExcl = new Set<string>([...excl, ...offBooks]);

  // 仅当确有改写需要时才动 selected_world_info，避免无配置时无谓重写。
  // hasNewEnabled：用户显式启用的书若尚未在 selected_world_info 中，必须追加以便 getGlobalLore 读取。
  const hasExcl = allExcl.size > 0;
  const hasMutation = [...processSet].some(name => modeOf(name) === 'force' || modeOf(name) === 'custom');
  const hasNewEnabled = enabled.some(n => !saved.includes(n));
  if (!hasExcl && !hasMutation && !hasNewEnabled) return null;

  // 持久化闸门：窗口内的临时改写（角色/聊天绑定书置空）若被并发持久化通道序列化，
  // 空值会落盘（内存 restore 救得回、磁盘救不回）。见 persist-gate.ts 模块注释。
  persistGateEnter();
  // 还原所需状态提升到 try 外：中途抛错时 catch 要做尽力还原（原缺陷：变异段无 restore
  // 路径，全局态带伤且无法回滚——现实可达性极低，但一旦发生污染持续到下次生成）
  const cwEx = !!cw && allExcl.has(cw);
  const chatBookEx = !!chatBook && allExcl.has(chatBook);
  type MutableEntry = { uid?: number | string; disable?: boolean };
  const mutated: Array<{ entry: MutableEntry; value: boolean }> = [];
  const restoreAll = (): void => {
    selected_world_info.length = 0;
    selected_world_info.push(...saved);
    if (cwEx && ch?.data?.extensions) ch.data.extensions.world = cw;
    if (chatBookEx) chat_metadata[METADATA_KEY] = chatBook;
    for (const m of mutated) m.entry.disable = m.value;
  };
  try {
    selected_world_info.length = 0;
    const newList = saved.filter(n => !allExcl.has(n));
    for (const name of enabled) {
      // 排除优先于启用：被排除的书即使仍在 enabled 列表里也不注入
      if (!allExcl.has(name) && !newList.includes(name)) newList.push(name);
    }
    selected_world_info.push(...newList);
    if (cwEx && ch?.data?.extensions) ch.data.extensions.world = '';
    // 聊天绑定书被排除/off：临时清空 chat_metadata[METADATA_KEY]，getChatLore 读到空串即返回 []（:4435）。
    // 与角色绑定书的临时改写同一模式；restore 还原原值。
    if (chatBookEx) chat_metadata[METADATA_KEY] = '';

    // 条目级 disable 变异：worldInfoCache 是 StructuredCloneMap 且 cloneOnGet:true
    // （world-info.js:882，已核实）——loadWorldInfo 命中缓存走 worldInfoCache.get 返回深拷贝
    // （world-info.js:2041），直接变异拷贝无法影响生成。故先 loadWorldInfo 确保书已进缓存，再经
    // Map.prototype.get.call 绕过 clone-on-get 拿到缓存内原始引用变异，restore 逐条还原。
    const overrides = bookEntryOverrides ?? {};
    for (const name of processSet) {
      if (allExcl.has(name)) continue; // off/排除书不注入，无需条目级变异
      const mode = modeOf(name);
      if (mode === 'follow') continue; // follow：纯酒馆原生 disable，覆盖不生效
      try {
        await loadWorldInfo(name); // 确保书已进缓存（其 set 为 cloneOnSet:false，存引用本身）
        const data = Map.prototype.get.call(worldInfoCache, name) as
          { entries?: Record<string, MutableEntry> } | undefined;
        if (!data?.entries) continue;
        const bookOverrides = overrides[name] ?? {};
        for (const entry of Object.values(data.entries)) {
          if (!entry || typeof entry.disable !== 'boolean') continue;
          const uidKey = `${entry.uid}`;
          if (mode === 'force') {
            // force 全启用：覆盖不生效（条目勾选框显示与生成一致）
            if (entry.disable) {
              mutated.push({ entry, value: entry.disable });
              entry.disable = false;
            }
          } else if (mode === 'custom') {
            // custom：按覆盖逐条；快照未覆盖的条目保持酒馆原状
            const ov = bookOverrides[uidKey];
            if (typeof ov !== 'boolean') continue;
            if (entry.disable === ov) {
              mutated.push({ entry, value: entry.disable });
              entry.disable = !ov;
            }
          }
        }
      } catch (err) {
        console.warn('[Choice] applyWIExcl 条目变异失败（保持酒馆原状）:', name, err);
      }
    }

    return {
      restore: () => {
        try {
          restoreAll();
        } finally {
          // 先还原再放行排队的持久化：放行时序列化读到的是完整还原后的状态
          persistGateExit();
        }
      },
    };
  } catch (err) {
    // 变异段自身抛错（理论上各写点均有守卫）：尽力还原已完成的全局改写 + 退出闸门防
    // 持久化悬挂，再原样上抛由调用方兜底
    try {
      restoreAll();
    } catch {
      /* 还原失败仅能记录，勿吞原始异常 */
    }
    persistGateExit();
    throw err;
  }
};

/** 世界书排他窗口互斥（模块级队列）：applyWIExcl 是对酒馆全局 WI 状态（selected_world_info/
 *  角色绑定书/chat_metadata/缓存条目 disable）的 save/restore，选项生成/润色两条链路
 *  并发时窗口交错——后者的 restore 会基于前者已改写的快照回滚，把临时排除永久留在酒馆状态。
 *  排队串行化消除交错；窗口已收窄到「消息构建完成即还原」（副 API 直连不再读酒馆世界书），
 *  排队等待为毫秒级。 */
let wiWindowTail: Promise<void> = Promise.resolve();
export async function runWIExclWindow<T>(task: () => Promise<T>): Promise<T> {
  const prev = wiWindowTail;
  let release!: () => void;
  wiWindowTail = new Promise<void>(resolve => (release = resolve));
  await prev;
  try {
    return await task();
  } finally {
    release();
  }
}

/** 世界书构建缓存：同一轮回复里选项生成与知识分析各要一次世界书，
 *  两次都会跑一遍 EJS 渲染——<% setvar %> 之类的副作用会被执行两次，
 *  既白花一次 getWorldInfoPrompt，也可能把酒馆的聊天变量改出与主生成不一致的状态。
 *  键覆盖「聊天内容 + 世界书参与范围 + 渲染开关」，任一变化即失效；
 *  TTL 兜底 EJS 变量被主生成改写的情况（主生成结束后短时间内缓存就该作废）。 */
const WI_CACHE_TTL_MS = 5000;
let wiCache: { key: string; at: number; buckets: WIBuckets } | null = null;
/** 在途构建：选项生成与知识分析并发时共用同一个 Promise，只扫一次世界书 */
let wiPending: { key: string; promise: Promise<WIBuckets> } | null = null;

/** 清空世界书缓存（切聊天时调用：聊天内容与参与范围都会变）。 */
export const resetWICache = (): void => {
  wiCache = null;
  wiPending = null;
};

const wiCacheKey = (gwi: WorldInfoGlobalSettings, cwi: ChatSettings['world_info']): string => {
  const ctx = window.SillyTavern?.getContext?.();
  const chatArr = (ctx?.chat ?? []) as Array<{ mes?: unknown; is_system?: boolean; is_user?: boolean }>;
  return JSON.stringify([
    snapshotChatIdentity(),
    computeChatFingerprint(chatArr),
    gwi.enabled,
    gwi.render_world_info_ejs,
    gwi.scan_max_context,
    cwi.excluded_books ?? [],
    cwi.enabled_books ?? [],
    cwi.book_entry_modes ?? {},
    cwi.book_entry_overrides ?? {},
  ]);
};

/** 构建世界书分桶（缓存 + 排他窗口 + 主生成闸门）。
 *
 *  排他窗口从「包裹整段消息构建」收窄到「只包世界书构建」：消息构建不再读酒馆
 *  世界书状态，没必要让临时改写持续到消息拼好为止。 */
export const buildWICached = async (
  gwi: WorldInfoGlobalSettings,
  cwi: ChatSettings['world_info'],
): Promise<WIBuckets | null> => {
  if (!gwi.enabled) return null;
  const key = wiCacheKey(gwi, cwi);
  const cached = wiCache;
  if (cached && cached.key === key && Date.now() - cached.at < WI_CACHE_TTL_MS) {
    wiStats.hits += 1;
    return cached.buckets;
  }
  if (wiPending?.key === key) return wiPending.promise;
  const promise = runWIExclWindow(async () => {
    // 主生成在途时先等它结束：窗口会临时改写酒馆全局世界书状态，
    // 与主生成并发会让主请求读到被改写的书表（详见 host-generation.ts）
    await waitForHostIdle();
    const { allExcl, enabled } = await resolveWIParticipation(gwi, cwi);
    const restore = await applyWIExcl(allExcl, enabled, cwi.book_entry_modes, cwi.book_entry_overrides);
    try {
      const buckets = await buildWI();
      wiStats.builds += 1;
      wiCache = { key, at: Date.now(), buckets };
      return buckets;
    } finally {
      restore?.restore();
    }
  });
  wiPending = { key, promise };
  try {
    return await promise;
  } finally {
    if (wiPending?.promise === promise) wiPending = null;
  }
};

/** parseOptions 已整体迁至 @/core/option-parse（纯函数、可单测）——此处 re-export 保持
 *  既有 import 点（enrich-input 等）零改动。迁移动机：提取起点出过实测事故，必须有
 *  vitest 覆盖，而 generator 依赖酒馆运行时无法直接单测。 */
export { parseOptions };

// 该配置的规则/示例自由文本：用户自行书写、无固定结构、不加任何标签，AI 原样读取。
// 空串返回 ''（不注入，通用行为零变化）；非空时由调用方原样拼到候选条目之后。
const buildConfigRuleText = (config: PoolConfig | null): string => config?.rules?.trim() ?? '';

// _target 预留：调用方语义上指定生成目标楼层，当前实现始终读取最新楼层上下文
export async function generateOptions(_target: GenerateTarget): Promise<ChoiceGeneration | null> {
  if (generatorState.loading) {
    toastr.info(t`选项生成中,请稍候`);
    return null;
  }
  const gs = useGlobalSettingsStore(),
    cs = useChatSettingsStore(),
    ps = usePoolSelectorStore();
  const gid = uuidv4();
  generatorState.loading = true;
  generatorState.generationId = gid;
  // controller 随入口创建：WI 排他窗口构建消息（loadWorldInfo fetch/EJS 渲染）可达秒级，
  // 此间点取消也要能 abort——此前在 API 调用前才创建，构建期取消无对象可 abort，
  // 照发请求白耗 token（cancelGeneration 只 abort 不复位，见其注释）
  genController = new AbortController();
  const signal = genController.signal;
  // 楼层身份快照：慢请求期间切聊天/删楼重编号会让 chat[messageId] 变成别的楼层，
  // 落库前比对引用拦截（见下方 isSameLayerIdentity 校验点）
  const layerIdentity = captureLayerIdentity(_target.messageId);
  const gwi = gs.settings.world_info;
  const cwi = cs.settings.world_info;
  try {
    // API 先查：未配置 API 时直接返回——否则会白跑一次世界书扫描 + EJS 渲染才发现发不出去
    const api = resolveCustomApi(gs.settings.active_api_id, gs.settings.apis);
    if (!api) {
      toastr.error(t`请先在设置中配置 API（API 地址 + 模型），然后重新生成`);
      return null;
    }
    const count = resolveCount(gs.settings.global_count_mode);
    // 抽取参数读全局 settings.generation（v35 起从 per-pool-config 收归全局）：条目池配置
    // 只管条目引用，切换池配置严禁带动生成参数（历史耦合：本处读生效池配置，切池配置
    // 分组抽取/冗余比例即跳变）。?? 兜底：v9 前古存档迁移曾 delete 过根字段，防御 undefined
    const gen = gs.settings.generation ?? GenerationSettings.parse({});
    const pool = resolvePool({
      effectivePool: ps.effectivePool,
      count,
      categoriesEnabled: gen.categories_enabled,
      shuffleFinal: gen.shuffle_final,
      pinnedOverflow: gen.pinned_overflow,
      // ?? 兜底：防御运行时被绕过 zod 的历史对象（理论上 schema default 已补 50），
      // 缺失时回退 schema 默认而非 0——静默关闭菜单模式违背本改造意图
      oversamplePct: gen.oversample_pct ?? GenerationSettings.parse({}).oversample_pct,
    });
    const pinnedCount = pool.pinned.length;
    // rule 在固定/候选两个分区都只作写作约束（v21 起不再是跳过条目的触发条件，
    // 候选条目必须全部使用），渲染不做分区差异，分区语义由提示词文本的说明承担
    const renderEntryLine = (e: PoolEntry): string => {
      let line = e.type;
      if (e.content.trim()) line += ': ' + e.content.trim();
      if (e.rule.trim()) line += ` [规则: ${e.rule.trim()}]`;
      return line;
    };
    const poolSelectedText = pool.drawn.map(renderEntryLine).join('\n');
    // 该配置的规则/示例原文内联进候选文本（config 级，纯 opt-in）：拼在候选条目行之后，
    // 随 {{pool_selected}} 一起展开进 option_task 的 user 消息——不新增消息、不改消息序列、
    // 不加任何标签，用户自行组织内容。空配置返回 ''，poolSelected 与现在完全一致。
    const configRuleText = buildConfigRuleText(ps.effectiveConfig);
    const poolSelectedTextFull = configRuleText
      ? `${poolSelectedText}${poolSelectedText ? '\n\n' : ''}${configRuleText}`
      : poolSelectedText;
    // 读上一 AI 楼层的已生成选项 + 当前楼层既有代，供后置去重参照（只读，不作条目）。
    // prevOptions 仍填充 Ctx 以兼容用户自定义模块引用 {{prev_options}} 的情况。
    const dedupRefs: string[] = [];
    try {
      const ctx = window.SillyTavern?.getContext?.();
      const chatArr: any[] = ctx?.chat ?? [];
      for (let i = _target.messageId - 1; i >= 0; i--) {
        const m = chatArr[i];
        if (m && !m.is_user && !m.is_system) {
          const swipeId = getMessageSwipeId(i);
          const data = getMessageChoiceData(i, swipeId);
          if (!data?.generations?.length) break;
          const gens = data.generations;
          const idx = data.currentIndex ?? gens.length - 1;
          const lastGen = gens[idx];
          if (lastGen?.options?.length) {
            dedupRefs.push(...lastGen.options.map((o: { text: string }) => o.text));
          }
          break;
        }
      }
      // 同楼重新生成：当前楼层被替换的版本也纳入参照集
      const curData = getMessageChoiceData(_target.messageId, getMessageSwipeId(_target.messageId));
      const curGen = curData?.generations?.[curData.currentIndex ?? curData.generations.length - 1];
      if (curGen?.options?.length) {
        dedupRefs.push(...curGen.options.map((o: { text: string }) => o.text));
      }
    } catch {
      /* 容错：读不到则 dedupRefs 保持空数组 */
    }
    const prevOptions = dedupRefs.join('\n');
    const c: Ctx = {
      count,
      pinnedCount,
      pinned: pool.pinned.map(renderEntryLine).join('\n'),
      poolSelected: poolSelectedTextFull || '无',
      input: '',
      // 直接取全局设置而非硬编码：buildMessages 的 augmentedCtx 会再按 isEnrich 覆盖，
      // 这里提供一致的非死值，避免误导后人（审计 A4）
      minChars: gs.settings.prompt_rules.option_min_chars,
      maxChars: gs.settings.prompt_rules.option_max_chars,
      enrichPersonStyle: '',
      optionPerson: '第三人称',
      enrichPerson: '第三人称',
      prevOptions,
    };
    const rules = gs.settings.prompt_rules;

    // 提示词来源（prompt_source）：'extension' = 本扩展模块管线（现状）；'st_preset' = 只用
    // 酒馆 CC 预设 + 内置任务指令（完全不读本扩展模块）。两条路径共用同一 WI 窗口——
    // 预设的 worldInfoBefore/After 槽位同样要按本扩展的参与范围扫描世界书
    const presetMode = gs.settings.prompt_source === 'st_preset';
    let presetSnapshot: StPresetSnapshot | null = null;
    if (presetMode) {
      presetSnapshot = readActiveStPreset(gs.settings.st_preset_name);
      if (!presetSnapshot || !presetSnapshot.prompts.length) {
        toastr.error(t`未找到可用的酒馆预设，请检查酒馆的 Chat Completion 预设，或改回本扩展提示词`);
        return null;
      }
    }

    // 模块管线只在扩展模式参与：预设模式不读模块，故不计算、也不弹「全禁用」提示
    let enabledModules: PromptModule[] = [];
    if (!presetSnapshot) {
      enabledModules = gs.sortedEnabledModules.filter(m => !m.enrich_only);
      // 全禁用兜底：静默回退全量默认模块——用户「全部关闭」的意图被无声推翻，至少明示。
      // 不改为「发空提示词」：那只会产出更离谱的回复且浪费一次请求。
      if (!enabledModules || enabledModules.length === 0) {
        toastr.warning(t`提示词模块已全部禁用，本次按默认模块生成`);
        enabledModules = [...DEFAULT_MODULES].filter(m => !m.enrich_only).sort((a, b) => a.order - b.order);
      }
    }

    // 合并请求（knowledge.merge_with_generation）：把知识边界分析并进本次生成请求。
    // 必须在构建消息前判定——buildMessages 要据此跳过 assistant_thinking（那条只认
    // thinking + options，会把 knowledge_patch 挤掉）。stale 很关键：报告新鲜时没有
    // 增量可算，追加任务只会白增输出长度。
    // 快照在发请求前拍下，落库时用同一套并发守卫（见 knowledge-state）。
    // 报告是否落后（合并判定与注入提示共用，避免重复算一次聊天指纹）。
    // fullWindowNeeded 也要算进来：编辑未抽样早期楼层不改变指纹，但它同样让报告过期，
    // 不认这个标记的话合并模式永远等不到那次补算。
    const knowledgeStale = gs.settings.knowledge.enabled
      ? isKnowledgeReportStale() || knowledgeState.fullWindowNeeded
      : false;
    // 间隔节流与独立分析的 received 路径同口径：未到间隔不追加合并任务，省的是
    // 同一份输出 token（合并任务的补丁块）；删除/滑动等完整窗口事件已由调度层转成
    // 独立分析，不会走到这里。未到间隔时注入侧照常带 stale 提示（见下方注入）。
    const knowledgeDue =
      knowledgeStale &&
      shouldAutoAnalyzeNow(
        cs.settings.knowledge_report.based_on_message,
        // 与分析终点同口径（跳过最新一楼时终点停在最后一条可见楼之前）：否则合并判定
        // 的 drift 会多算被跳过的楼层，间隔节流提前触发。
        currentAnalysisMessageCount(),
        gs.settings.knowledge.auto_refresh_interval,
        false,
      );
    const knowledgeMerge =
      gs.settings.knowledge.enabled &&
      gs.settings.knowledge.auto_analyze &&
      gs.settings.knowledge.merge_with_generation &&
      knowledgeDue
        ? takeSnapshot()
        : null;
    // 合并请求在途标记：独立分析据此挂起（见 knowledge-analysis.scheduleKnowledgeRefresh），
    // 等本次生成结束再补跑，避免两次请求争同一个修订号
    generatorState.mergeActive = !!knowledgeMerge;

    // 世界书构建（缓存 + 排他窗口 + 主生成闸门，见 buildWICached）：
    // 排他窗口只包住「读酒馆世界书」这一段，构建完立即还原；消息构建不再读世界书状态。
    // 知识分析链路复用同一份缓存：同一轮回复不再跑两遍 EJS（setvar 副作用会双跑）。
    // 扩展模式没启用任何世界书模块时整段跳过（省一次 getWorldInfoPrompt + EJS 渲染）；
    // 预设模式始终要世界书（槽位 + 深度注入都取自它）。
    const needsWI = presetSnapshot
      ? true
      : enabledModules.some(
          m =>
            m.enabled && ['world_info_before', 'world_info_after', 'wi_depth_before', 'wi_depth_after'].includes(m.id),
        );
    const wiBuckets = needsWI ? await buildWICached(gwi, cwi) : null;
    const { messages, taskUser } = presetSnapshot
      ? await buildPresetModeMessages(c, rules.context_rounds, presetSnapshot, false, !!knowledgeMerge, wiBuckets)
      : await buildMessages(enabledModules, c, rules.context_rounds, false, !!knowledgeMerge, wiBuckets);

    // 运行时追加指令统一出口（v61 骰式行先例）：**排在提示词末尾**——
    // 合并任务声明的输出契约（thinking → knowledge_patch → options）必须是模型读到的
    // 最后一条指令，否则会被后面的模块（默认是 assistant_thinking「再输出 <options>」）冲淡。
    // 落点规则见 core/runtime-line.ts（有单测锁住：既不插进聊天历史，也不被后置模块盖过）。
    const appendRuntimeLine = (line: string): void => {
      appendRuntimeLineTo(messages, line, taskUser);
    };

    // 知识边界报告注入：把上一轮分析出的「已知/存疑/未知」表作为 system 参考块插到任务
    // 指令之前。放在这里而不是模块管线里，是因为预设模式不读 prompt_rules.modules——
    // 两条来源必须共用同一个注入点才都生效。报告为空（从未分析）时零变化。
    // 宏必须在此替换：注入发生在模块管线的 substituteParams 之后，不替换会把 {{user}}
    // 原样发给模型（酒馆后端不处理请求体里的宏）。
    // 合并模式不注入：合并任务自带同一张表并要求「先更新边界再生成」，再注入一份旧表
    // 会出现两份互相矛盾的结论（注入块说「必须遵守」，合并任务说「先改再写」）。
    let knowledgeInjected = false;
    if (
      gs.settings.knowledge.enabled &&
      shouldInjectKnowledge(gs.settings.knowledge.inject_enabled, !!knowledgeMerge)
    ) {
      // chat 的导出类型是 TavernHelper 子集（message/role），运行时是 ST 原生楼层
      // （mes/is_user/is_system）——与 panel-mount 同款断言
      const injection = renderKnowledgeInjectionDetailed(cs.settings.knowledge_report, {
        sceneText: buildSceneText(chat as unknown as StChatMessage[], 4),
        maxEntries: gs.settings.knowledge.inject_max_entries,
        charBudget: gs.settings.knowledge.inject_char_budget,
        // 报告落后于当前聊天时说明一句：旧结论仍作约束，但与当前场景冲突时以场景为准。
        // 「跳过最新一楼」按设计就落后最新一楼（指纹口径不算 stale），注入侧仍须带这句，
        // 否则最新一楼刚揭晓的事实会被旧表里的 unknown 压回去。
        stale: knowledgeStale || knowledgeSkipLatest(),
      });
      if (injection.block) {
        injectKnowledgeBlock(messages, substituteParams(injection.block), taskUser);
        knowledgeInjected = true;
        // 调试页据此核对「注入了哪些条目、哪些因预算省略」
        lastKnowledgeInjection.value = {
          chosen: injection.chosen.map(e => ({ id: e.id, topic: e.topic, status: e.status })),
          omitted: injection.omitted,
          usedChars: injection.usedChars,
          total: injection.total,
        };
        // 调试页快照在 buildMessages 内就已拍下（不含本次注入），此处覆盖为注入后的最终形态
        lastBuildMessages.value = structuredClone(messages);
      }
    } else if (knowledgeMerge) {
      // 合并模式不注入：调试页不要留着上一轮的报告冒充本轮
      lastKnowledgeInjection.value = undefined;
    }

    // v61 骰式表达式（dice.allow_formula）：开启时向 option_task user 消息追加一句骰式标注
    // 指令（运行时多 token，不改用户提示词），让 AI 在相关选项上输出真实骰式。
    if (gs.settings.dice.allow_formula) {
      appendRuntimeLine(
        t`可选进阶：若某条选项涉及具体骰子检定，可在标题标注真实骰式与需求值，格式 [标题|骰式|需求值]（如 [攻击|2d6+3|70]）；不涉及的选项保持原有格式即可。`,
      );
    }

    // v67 COC 判定方向教学（dice.low_roll）：core_rules 默认教的是难度制「越难标得越高」，
    // low 模式语义相反（第三段=能力值，越有把握标得越高；掷 ≤ 需求值成功），且档位兜底已按
    // 100−v 对偶（见 option-format.gradeFallbackRate）——不追加这句 AI 会按难度制标注，
    // low 模式下难度整体反转。同骰式行：运行时追加，不改用户提示词。
    if (gs.settings.dice.enabled && gs.settings.dice.low_roll) {
      appendRuntimeLine(
        t`判定方向（COC 百分位，覆盖前文「越难标得越高」的说明）：标题第三段的需求值代表达成该行动所需的能力/技艺水平（0-100），掷出 ≤ 需求值才算成功——行动对能力要求越高标得越低，越有把握标得越高。`,
      );
    }

    // 关闭「打乱结果」时让输出顺序对齐条目库：候选列表已由 resolvePool 排回库顺序，
    // 但模型仍可能自行调序；这句是它读到的最后一条顺序指令（合并任务仍排在其后）。
    // 分区语义不变：固定条目仍先输出，候选按条目池段内顺序随后。
    if (!gen.shuffle_final && (pool.pinned.length > 0 || pool.drawn.length > 0)) {
      appendRuntimeLine(
        t`候选素材已按条目库顺序给出：先按「固定条目」段中出现的顺序输出固定条目的候选，再按「候选条目池」段中出现的顺序输出其余候选；自行补充的候选放在最后。不要打乱这个顺序。`,
      );
    }

    // 合并任务放在所有运行时追加之后：输出契约是模型读到的最后一条指令，
    // 否则会被骰式行冲淡。
    if (knowledgeMerge) {
      const report = cs.settings.knowledge_report;
      const tableRevision = knowledgeMerge.revision;
      appendRuntimeLine(
        substituteParams(
          buildMergedKnowledgeTask({
            existingTable: renderExistingTable(report.entries, tableRevision),
            revision: tableRevision,
            // 合并请求仍会读到最新一楼（同一次请求还要出选项），靠任务指令把它排除在
            // 边界更新之外——与独立分析截尾窗口同一语义。
            skipLatest: knowledgeSkipLatest(),
          }),
        ),
      );
      lastBuildMessages.value = structuredClone(messages);
    }

    // 调试页快照统一在这里拍：注入/合并两条分支各自拍过快照，但只开骰式行
    // （dice.allow_formula / low_roll）时拍到的仍是追加前的形态——调试页会与真实请求对不上
    lastBuildMessages.value = structuredClone(messages);

    // 预设采样跟随（st_preset_sampling）：只覆盖采样项，连接层仍用副 API 配置。
    // max_tokens 另套输出下限：预设为正文续写设计，值往往只有几百，直接沿用会把
    // <options> 截在半截（解析不出任何选项）。合并模式额外为补丁块预留 token。
    let sampling = presetSnapshot && gs.settings.st_preset_sampling ? presetSnapshot.sampling : undefined;
    sampling = applySamplingFloor(sampling, count, rules.option_max_chars, knowledgeMerge ? 800 : 0);
    // 提示词后处理透传（取值链：预设框架 ForcedPostProcessing → 预设顶层 → 酒馆实时）
    // 与脚本层档位——仅预设模式；扩展模式两者恒不生效
    const postProcessing =
      presetSnapshot && gs.settings.st_preset_post_processing
        ? resolvePresetPostProcessing(gs.settings.st_preset_name, presetSnapshot.postProcessing)
        : undefined;
    const scriptLayer: PresetScriptLayer = presetSnapshot ? gs.settings.st_preset_script_processing : 'off';

    // 调试页：本轮请求的实际形态（哪些开关生效、输出上限取自谁）
    lastGenerationContext.value = {
      promptSource: presetSnapshot ? 'st_preset' : 'extension',
      knowledgeMerge: !!knowledgeMerge,
      knowledgeInjected,
      knowledgeStale,
      samplingMaxTokens: sampling?.max_tokens,
      postProcessing,
      scriptLayer,
    };

    // 取消早退：构建完成后、发请求前再查一次（controller 已在入口创建，abort 已生效）
    if (cancelled) return null;

    const raw = await callSecondaryApiWithRetry(
      messages,
      api,
      gs.settings.retry_count,
      gs.settings.retry_interval,
      signal,
      false,
      sampling,
      postProcessing,
      scriptLayer,
    );
    if (cancelled) return null;
    // 合并请求的返回值里同时有两个块：先落知识补丁，再解析选项。两者互不阻塞——
    // 补丁解析失败不影响出选项，选项解析失败也已保住知识更新（省下的那次上下文没白花）。
    // 守卫失败（期间切聊天/改楼/手动改报告）静默丢弃，绝不把旧结论写进新内容。
    if (knowledgeMerge) {
      const patch = parseMergedKnowledge(raw);
      // 修订号明确不符说明模型拿的是旧表（或自行编造）：补丁丢弃，选项照常保留。
      // null = 弱模型漏传修订号，不据此丢弃（本地 revision 守卫仍然有效）。
      if (patch && (patch.baseRevision === null || patch.baseRevision === knowledgeMerge.revision)) {
        // 基线由 commitKnowledgePatches 取 snapshot.entries（= 请求发出时的那张表）
        commitKnowledgePatches(patch.patches, knowledgeMerge);
        knowledgeState.tick += 1;
      }
    }
    const parsed = parseOptions(stripMergedKnowledge(raw), count).map(t => ({ text: t, sourceEntryId: null }));
    if (!parsed.length) {
      toastr.error(t`未能解析出任何选项,请检查模型输出`);
      return null;
    }
    let options: ChoiceOption[] = parsed;
    const genCfg = gs.settings.generation;
    if (genCfg.dedup_enabled) {
      const r1 = dedupOptions(
        parsed.map(o => o.text),
        dedupRefs,
        genCfg.dedup_threshold,
      );
      let kept = r1.kept;
      let dropped = r1.droppedCount;
      let details = r1.details;
      let refilled = false;
      // 累计解析数：refill 剔除比例的分母用累计值——旧实现固定用首批 parsed.length，
      // 分母不随轮次增长使比例单调虚高、refill 提前放弃
      let totalParsed = parsed.length;
      // refill 循环：直到凑够 count 条或 refill 无新产出为止，防止最终数量不足。
      // 上限 2 轮防模型持续返回重复内容导致死循环。
      let refillRound = 0;
      const MAX_REFILL_ROUNDS = 2;
      while (kept.length < count && refillRound < MAX_REFILL_ROUNDS) {
        refillRound++;
        // 若累计剔除比例 > 60%，说明模型可能整体重复，停止 refill
        if (dropped / totalParsed > 0.6) break;
        refilled = true;
        const need = count - kept.length;
        // 补丁只在首轮提交一次：把带 <knowledge_patch> 的原始输出当 assistant 历史会
        // 诱导模型重复判定（补丁会被剥离丢弃，白耗输出），且等于告诉它「这种输出被接受」。
        // 仅在合并模式下追加这句——普通生成没有补丁任务，多一句反而制造不存在的契约。
        const noPatchHint = knowledgeMerge ? '本轮不要再输出知识边界补丁。' : '';
        const refillMessages: ChatMsg[] = [
          ...messages,
          { role: 'assistant', content: stripMergedKnowledge(raw) },
          {
            role: 'user',
            // 剔除数用当前累计值（dropped），首轮后恒等 r1 数字会与实际不符；
            // dropped 含同批内互相重复（dedupOptions 批内互重），措辞勿只提「此前选项」
            content: `以上 <options> 中有 ${dropped} 条重复选项已剔除（含与此前选项及同批内互相重复）。请再生成恰好 ${need} 条新的行动选项，不得与已给选项及此前方向重复；格式、人称、场景锚定要求不变，先 <thinking> 后 <options>。${noPatchHint}`,
          },
        ];
        lastBuildMessages.value = structuredClone(refillMessages);
        const refillRaw = await callSecondaryApiWithRetry(
          refillMessages,
          api,
          gs.settings.retry_count,
          gs.settings.retry_interval,
          signal,
          false,
          sampling,
          postProcessing,
          scriptLayer,
        );
        if (cancelled) return null;
        const refillParsed = parseOptions(stripMergedKnowledge(refillRaw), need).map(t => ({
          text: t,
          sourceEntryId: null,
        }));
        totalParsed += refillParsed.length;
        const rNext = dedupOptions(
          refillParsed.map(o => o.text),
          [...dedupRefs, ...kept],
          genCfg.dedup_threshold,
        );
        dropped += rNext.droppedCount;
        details = details.concat(rNext.details);
        kept = kept.concat(rNext.kept);
        // 若本次 refill 解析为空或去重后无新条目，停止循环，避免无限请求。
        if (!refillParsed.length || !rNext.kept.length) break;
      }
      options = kept.slice(0, count).map(t => ({ text: t, sourceEntryId: null }));
      lastDedupReport.value = {
        dropped,
        refilled,
        details,
        threshold: genCfg.dedup_threshold,
        refs: dedupRefs,
      };
      if (dropped > 0) {
        toastr.warning(t`剔除 ${dropped} 条重复选项，已补齐 ${kept.length - r1.kept.length} 条`);
      }
    }
    if (!options.length) {
      toastr.error(t`未能解析出任何选项,请检查模型输出`);
      return null;
    }
    // 本轮实际进入候选菜单的池条目 id 集合（固定必发 pinned + 抽签 drawn）：随消息持久化，
    // 供条目级统计归因。此前只记 pool.drawn 漏掉 pinned——pinned 同样注入提示词
    // 参与生成，漏记会让「参与数」与发给 AI 的候选不一致（选项是 AI 自由文本，只能记轮次
    // 级集合做整轮归因，无法逐项映射到单条）。pool.pinned 已含 pinned_overflow 截断后的最终集。
    // 单一来源 roundEntries：poolEntryIds（统计口径）与 matchSignals（精确归因候选）
    // 同源派生，新增候选来源时只改一处，避免统计与匹配静默失配
    const roundEntries = [...pool.drawn, ...pool.pinned];
    const poolEntryIds = roundEntries.map(e => e.id);
    // 精确归因（v53）：对最终保留的每条选项与当轮候选条目（含 pinned）做文本匹配，
    // 结果写入 option.matchedEntryId 随消息持久化——统计「命中」只记匹配条目，
    // 被 AI 舍弃的候选不产生命中；匹配不上的选项（AI 自由发挥）为 null。
    // 候选信号预计算一次（bigram 集合复用），前缀匹配按最长 type 优先
    const matchSignals = prepareMatchSignals(roundEntries);
    for (const o of options) {
      o.matchedEntryId = matchOptionToEntry(o.text, matchSignals, OPTION_MATCH_THRESHOLD)?.id ?? null;
    }
    // 生成时的统计维度：命中回写优先归到本维度，防止切 config 后回看旧楼层记错 scope
    const scopeId = usePoolSelectorStore().effectiveConfig?.id ?? NONE_SCOPE;
    const generation: ChoiceGeneration = {
      id: gid,
      timestamp: Date.now(),
      count,
      options,
      poolEntryIds,
      scopeId,
    };
    // 跨聊天防护：身份不符（切聊天/删楼重编号）整体丢弃——统计记账与消息落库
    // 必须同进同退，否则统计已记、结果写进别家楼层的单侧分裂
    if (!isSameLayerIdentity(layerIdentity, _target.messageId)) {
      toastr.info(t`聊天已切换，本次生成的选项已丢弃`);
      return null;
    }
    // 新手引导第 8 步"去生成第一组选项"的完成信号：只在选项生成成功时置位，
    // 润色（enrich-input）不算——引导验证的是主链路
    lastOptionsGeneratedAt.value = Date.now();
    // 统计口径：仅行动选项生成成功（实际保留条数）计数，润色/条目生成不计入。
    // 与 lastOptionsGeneratedAt 同处成功路径，失败/取消/空解析不会走到这里；
    // poolEntryIds 与 generation 同源，轮次共现归因到当轮全部参与条目；
    // gid 写入窗口记录供命中回写 hit，count 由 options.length 推导期望基线；
    // scopeId 传入生成时维度（与 generation.scopeId 同源），统计层不再二次解析
    recordOptionsGenerated(options, poolEntryIds, gid, scopeId);
    return generation;
  } catch (e) {
    if (cancelled) return null;
    console.error('Choice generation failed', e);
    toastr.error(t`选项生成失败:${e instanceof Error ? e.message : String(e)}`);
    return null;
  } finally {
    cancelled = false;
    genController = null;
    generatorState.loading = false;
    generatorState.generationId = null;
    generatorState.mergeActive = false;
  }
}

export function cancelGeneration() {
  // 无生成时调用不留毒标志：cancelled 复位只发生在生成运行的 finally，若导出函数在
  // 空闲期被置位（当前调用方均有 isGenerating 守卫，防御未来新增调用点），下一次生成
  // 会在请求发起前与流式读取等取消检查点被静默丢弃且无任何提示。abort 空转无害。
  if (!generatorState.loading) return;
  cancelled = true;
  genController?.abort();
  // 不复位 generatorState/genController：abort 触发的旧生成 finally 在微任务中
  // 紧随执行并负责复位。若在此同步清空，会打开「取消 → 立即重新生成」竞态窗口——
  // 旧 finally 晚于新生成同步段运行时，会把新代的 loading/controller/代 id 覆盖掉
  //（新生成实际在跑但按钮态错乱、取消失效）。复位延迟一帧（<16ms）无感知。
}

// ── 条目库 AI 生成（v74 曾整体移除，v79 按用户要求恢复）────────────────────────

/** AI 条目池生成结果项：replaceTargetId 存在则替换该已有条目（改 type/content/rule），否则为新增条目。
 *  replaceOriginal 仅用于 UI 预览被替换的原文，不参与注入逻辑。 */
export type PoolGenItem = {
  type: string;
  content: string;
  rule: string;
  replaceTargetId?: string;
  replaceOriginal?: string;
};

/** 条目池生成状态：与行动选项生成的 generatorState 分离，互不干扰。
 *  独立控制器便于对话框「取消」按钮精准 abort 当次条目池生成。 */
export const poolGenState = reactive({ loading: false });
let poolGenController: AbortController | null = null;

/** 条目池生成系统提示词：写死，不进 PromptEditor、不依赖预设。
 *  与行动选项生成提示词刻意分离：输出契约是 JSON 数组（type/content/rule/replace），
 *  与行动选项输出改 JSON 的决策同向，但结构不同，故不复用 parseOptions。
 *  输出格式在此钉死（四字类型/纯文本指令/可选规则），条目种类语义由弹窗自由输入并经
 *  poolGenKindBlock 注入；条目库重构后 type/rule 是一等字段，生成结果必须能落进这两个字段，
 *  否则类型标签会被塞回 content（UI 的"AI 生成指令"框）。
 *  下游会传入带序号的"当前层已有条目"，要求 AI 去重并可用 replace 字段提替换建议。 */
const POOL_GEN_SYSTEM_PROMPT = `你是「行动条目池生成器」，负责为角色扮演对话的"行动选项"功能产出候选条目。

用户消息中会给出【当前层已有条目】（带序号 1、2、3…）。

【输出格式（严格 JSON）】
只输出一个 JSON 数组，每个元素为一个对象：
- "type"：条目类型，必须为四字中文标签（如"顺势而为"、"选项指导"），概括条目定位，逐条独立判断，不得留空。
- "content"：AI生成指令。纯文本，直接写指令/指引/行动方向本身，禁止任何符号装饰——不得带类型前缀（如"[针锋相对]"）、序号、引号包裹、表情；类型只能写在 "type" 字段。字数与写法跟随条目种类与用户要求；未指明时默认简洁行动方向（5-25 个中文字符，只写行动方向，不写对白原文、不预判他人反应、不写动作细节描写）。
- "rule"：规则指导（可选）——生成对应选项时的补充约束，没有则写空字符串 ""。
- "replace"：仅替换建议填写：要替换的【当前层已有条目】序号（数字，1-based）；新增条目必须省略此字段。

【生成要求】
1. 条目总数以用户消息为准；条目种类必须跟随用户要求——用户要"选项指导"就写指导/约束文本，要"行动方向"才写具体行动，严禁把指导类要求做成具体选项。
2. 新增条目不得与已有条目重复或高度雷同。
3. 若某条已有条目较弱、与其他条目重叠或表达不佳，可输出替换建议（携带 "replace" 序号），并给出新的 type/content/rule。
4. 新增之间、以及与已有之间，切入点/情绪态度/应对策略须有明显差异，禁止同质化。
5. 不输出思考过程、解释或前后缀语；除 JSON 数组本身（可包在代码块中）外不输出任何文字。`;

/** 解析条目池生成输出：主路径 JSON（[{type,content,rule,replace?}]，与行动选项输出改 JSON 的决策同向），
 *  回退路径按行解析并提取类型前缀。与 parseOptions 刻意分离：条目池不依赖 <options> 标签，勿合并逻辑。
 *  返回 {type, content, rule, replaceTarget?}：replaceTarget 为已有条目的 1-based 序号，
 *  由 generatePoolEntries 映射为已解析的 replaceTargetId（解析器不接触 store）。
 *  键名必须与 generatePoolEntries 的消费端一致（曾因 text→type+content 迁移漏改此处
 *  导致生成条目 type/content 全为 undefined，勿再把键名单独改回）。 */
type ParsedPoolGenItem = { type: string; content: string; rule: string; replaceTarget?: number };

/** 宽松取条目对象字段：缺省字段补空串；replace 兼容数字/数字字符串，非正数视为新增 */
const pickPoolGenFields = (x: any): ParsedPoolGenItem | null => {
  if (!x || typeof x !== 'object') return null;
  const type = typeof x.type === 'string' ? x.type.trim() : '';
  const content = typeof x.content === 'string' ? x.content.trim() : '';
  if (!type && !content) return null;
  const replaceRaw = typeof x.replace === 'number' ? x.replace : parseInt(String(x.replace ?? ''), 10);
  return {
    type,
    content,
    rule: typeof x.rule === 'string' ? x.rule.trim() : '',
    replaceTarget: Number.isFinite(replaceRaw) && replaceRaw >= 1 ? replaceRaw : undefined,
  };
};

function parsePoolGenItems(text: string, count: number): ParsedPoolGenItem[] {
  // 先去除 thinking/reasoning/thought 标签块，与 parseOptions 共用同一正则（见 option-parse.ts）
  let c = text.replace(STRIP_REASONING_TAGS_RE, '').trim();
  // 去掉可能的代码块包裹
  c = c
    .replace(/^```[a-zA-Z]*\s*/i, '')
    .replace(/\s*```$/, '')
    .trim();

  const items: ParsedPoolGenItem[] = [];
  const push = (item: ParsedPoolGenItem | null) => {
    if (item && items.length < count) items.push(item);
  };

  // JSON 主路径：取首个 [ 到最后一个 ]，修尾随逗号后解析；字符串元素整条落 content
  const arrStart = c.indexOf('[');
  const arrEnd = c.lastIndexOf(']');
  // 主路径与抢救路径共用的数组落地：字符串元素整条落 content，对象取字段
  const pushFromArray = (p: unknown[]): boolean => {
    for (const x of p) {
      if (typeof x === 'string') {
        const s = x.trim();
        if (s) push({ type: '', content: s, rule: '' });
      } else {
        push(pickPoolGenFields(x));
      }
      if (items.length >= count) break;
    }
    return items.length > 0;
  };
  if (arrStart !== -1 && arrEnd > arrStart) {
    try {
      const p = JSON.parse(stripTrailingCommas(c.slice(arrStart, arrEnd + 1)));
      if (Array.isArray(p)) {
        if (pushFromArray(p)) return items;
      }
    } catch {
      /* 非 JSON，走截断抢救/回退 */
    }
  }

  // 截断抢救：流式代理可能在 JSON 中途以 finish_reason=length 掐断输出（实测假流式代理
  // 163 token 即截断），数组没有闭合的 ']'，主路径必然失败，而按行回退解析对 JSON 碎片
  // 只会产出垃圾条目。找字符串感知的最后一个完整对象结尾 '}'，截断到该处补 ']' 再解析——
  // 能救回多少条算多少，救回条数少于请求数属可接受降级；仍失败才落入按行回退解析。
  if (arrStart !== -1) {
    let lastBrace = -1;
    let inStr = false;
    let esc = false;
    for (let i = arrStart; i < c.length; i++) {
      const ch = c[i];
      if (inStr) {
        if (esc) esc = false;
        else if (ch === '\\') esc = true;
        else if (ch === '"') inStr = false;
        continue;
      }
      if (ch === '"') inStr = true;
      else if (ch === '}') lastBrace = i;
    }
    if (lastBrace > arrStart) {
      try {
        const p = JSON.parse(stripTrailingCommas(c.slice(arrStart, lastBrace + 1) + ']'));
        if (Array.isArray(p) && pushFromArray(p)) return items;
      } catch {
        /* 抢救失败，走回退 */
      }
    }
  }

  // 回退路径：宽松按行解析，兼容编号列表/无序列表/逐行 JSON 对象
  // 替换前缀："替换#N：文本" 或 "替换N: 文本"（N=已有条目序号），序号后须紧跟 : 或 ：
  const replaceRe = /^替换\s*#?(\d+)\s*[:：]\s*(.+)$/;
  // 去掉行首编号 "1." / "2)" / "3、" 与无序列表符 "- " / "• "；
  // 编号分隔符后须非数字，避免误吞 "10.5" 这类十进制开头的条目
  const stripMarker = (l: string) => l.replace(/^\s*(?:\d+[.)、](?!\d)|[-•])\s*/, '').trim();
  // 类型前缀提取：【短标签】正文 / [短标签] 正文 / 短标签：正文（标签限长，降低正文自带冒号被误判为标签的概率）。
  // 半角方括号必须支持：renderPoolEntryLine 喂给 AI 的已有条目格式就是 [type] content，
  // 模型在回退场景模仿该格式输出时类型才能被还原，否则丢失到 content
  const bracketTypeRe = /^【(.{1,10}?)】\s*(.+)$/;
  const halfBracketTypeRe = /^\[([^\][]){1,10}\]\s*(.+)$/;
  const colonTypeRe = /^([^：:]{1,6})[：:]\s+(.+)$/;
  for (const raw of c.split(/\r?\n/)) {
    let l = raw.trim();
    if (!l || /^<\/?\w+>$/i.test(l)) continue;
    // 先剥行首列表标记，再去判别是否为替换前缀
    l = stripMarker(l);
    if (!l) continue;
    // 逐行 JSON 对象兜底（模型输出 {...} 而非数组时）
    if (l.startsWith('{') && l.endsWith('}')) {
      try {
        push(pickPoolGenFields(JSON.parse(l)));
        if (items.length >= count) break;
        continue;
      } catch {
        /* 普通文本行，继续按前缀解析 */
      }
    }
    let type = '';
    const rm = l.match(replaceRe);
    if (rm) {
      // 替换行的文本也剥一次列表标记（模型可能写 "替换#2：1. 新文本"）
      l = stripMarker(rm[2]);
      if (!l) continue;
    }
    // 类型提取须在替换判定之后：替换行正文可能自带类型前缀
    const bm = l.match(bracketTypeRe);
    const hm = bm ? null : l.match(halfBracketTypeRe);
    const cm = !bm && !hm ? l.match(colonTypeRe) : null;
    if (bm) {
      type = bm[1].trim();
      l = bm[2].trim();
    } else if (hm) {
      type = hm[1].trim();
      l = hm[2].trim();
    } else if (cm) {
      type = cm[1].trim();
      l = cm[2].trim();
    }
    push({ type, content: l, rule: '', replaceTarget: rm ? parseInt(rm[1], 10) : undefined });
    if (items.length >= count) break;
  }
  return items;
}

/** 已有条目列表/替换预览的统一渲染：[type] content（type 空则只列 content）。
 *  该格式被回退解析器的 halfBracketTypeRe 支持往返还原——喂给 AI 的已有条目格式
 *  必须能被模型模仿输出后再解析出类型，改动渲染格式前先确认解析器覆盖。 */
const renderPoolEntryLine = (e: { type: string; content: string }): string => {
  const t = e.type.trim();
  const c = e.content.trim();
  return t ? `[${t}] ${c}` : c;
};

/** 条目种类注入块：条目库 AI 生成的种类由弹窗自由输入（预设：选项指导/行动方向/由AI判断，
 *  其他任意文本=自定义种类），不再依赖提示词兜底猜测。
 *  guide=指导AI生成选项的条目（content 是给选项生成 AI 的要求，不是具体行动），type 由 AI 逐条判断四字标签；
 *  action=简洁行动方向；由AI判断=不注入，沿用系统提示词的"跟随用户要求"兜底；
 *  自定义种类=把种类名嵌进语义块，content 按该种类定位撰写。
 *  与【生成要求】冲突时以本块为准——自由文本要求无法可靠传达种类语义，这正是本功能的由来。 */
const poolGenKindBlock = (kind: string): string => {
  const k = kind.trim();
  if (k === '行动方向') {
    return `\n\n【条目种类：行动方向】本次所有条目的 "content" 为简洁行动方向（5-25 个中文字符，只写行动方向，不写对白原文、不预判他人反应、不写动作细节描写）。`;
  }
  if (k === '由AI判断') {
    return '';
  }
  if (k === '' || k === '选项指导') {
    return `\n\n【条目种类：选项指导】本次所有条目都是写给"生成选项的AI"的指导，不是具体行动方向：
- "content" 必须是对选项生成的要求/约束/取舍指引（如"每批选项中至少一条推进当前事件"、"涉及对白的选项对白不超过两句"、"出现危险情境时必须有可回避的选项"），不得是"下一步做什么"的具体行动。
- "rule" 通常留空 ""（content 本身就是约束），确有补充约束时才写。
本块与用户消息【生成要求】中关于条目种类的描述冲突时，以本块为准。`;
  }
  return `\n\n【条目种类：${k}】本次所有条目属于「${k}」类：content 按该种类的定位撰写，并结合用户消息中的生成要求；输出格式要求（四字类型、纯文本指令、可选规则指导）不变。`;
};

/** 条目池 AI 生成：复用活动 API（与 generateOptions 同一套 resolveCustomApi），
 *  始终带角色描述/性格/场景以贴合角色语气；includeContext 时纳入近 N 轮聊天历史。
 *  kind 为弹窗自由输入的条目种类（空串=选项指导；"行动方向"/"由AI判断"=专用预设；
 *  其他文本=自定义种类，语义块见 poolGenKindBlock）。
 *  targetType 非空时写入 system+user 强制所有生成条目使用该类型（显式覆盖，优先于四字判断），
 *  留空则 type 由 AI 逐条判断四字标签；不做生成后改写标签——那会给不匹配的内容错挂类型。
 *  模块一律按自身 role 发送（无预填充开关；行动选项生成同样不依赖预填充，默认
 *  起手模块为 system 指令），stream 由 api.stream 决定。 */
export async function generatePoolEntries(params: {
  count: number;
  requirements: string;
  includeContext: boolean;
  targetType: string;
  kind: string;
}): Promise<PoolGenItem[]> {
  if (poolGenState.loading) {
    toastr.info(t`条目生成中,请稍候`);
    return [];
  }
  const gs = useGlobalSettingsStore();
  const api = resolveCustomApi(gs.settings.active_api_id, gs.settings.apis);
  if (!api) {
    toastr.error(t`请先在设置中配置 API（API 地址 + 模型），然后重新生成`);
    return [];
  }
  poolGenState.loading = true;
  poolGenController = new AbortController();
  try {
    // 快照总条目库已有条目：喂给 AI 的编号列表 + inject 时序号→id 映射；
    // rule 一并快照，用于替换行在 AI 未给规则时预填原规则（避免注入时静默清空）
    const existing = gs.settings.master_pool.map(e => ({ id: e.id, type: e.type, content: e.content, rule: e.rule }));
    const existingList = existing.length
      ? existing.map((e, i) => `${i + 1}. ${renderPoolEntryLine(e)}`).join('\n')
      : '（无）';
    const forceType = params.targetType.trim();
    // type 一律由 AI 逐条判断四字标签（与默认条目库的四字惯例一致）；guide 不再强制统一
    // "选项指导"——种类语义由 poolGenKindBlock 承担，手填目标类型仍是显式覆盖
    // 强制类型双路下发（system + user）：只改 user 或只改 system 时，部分模型会忽略较弱一侧
    const systemPrompt =
      POOL_GEN_SYSTEM_PROMPT +
      poolGenKindBlock(params.kind) +
      (forceType ? `\n\n【强制类型】本次所有生成条目的 "type" 字段必须为 "${forceType}"，不得使用其他类型。` : '');
    const messages: ChatMsg[] = [{ role: 'system', content: systemPrompt }];
    // 角色描述/性格/场景：贴合角色语气，与 buildMessages 同源同法（substituteParams；V1/浅卡走 readCharacterFields 兜底）
    for (const field of Object.values(readCharacterFields(getStCharacter(this_chid)))) {
      if (field) messages.push({ role: 'system', content: substituteParams(field) });
    }
    if (params.includeContext) {
      for (const m of buildChatHistory(gs.settings.prompt_rules.context_rounds)) messages.push(m);
    }
    messages.push({
      role: 'user',
      content:
        `请生成 ${params.count} 条行动条目建议。\n` +
        (forceType ? `强制类型：所有生成条目的 type 必须为 "${forceType}"。\n` : '') +
        `已有条目：\n${existingList}\n用户要求：\n${params.requirements}`,
    });
    const raw = await callSecondaryApiWithRetry(
      messages,
      api,
      gs.settings.retry_count,
      gs.settings.retry_interval,
      poolGenController.signal,
    );
    const parsed = parsePoolGenItems(raw, params.count);
    // 把 1-based 序号映射为已解析的 replaceTargetId + 原文；越界序号降级为新增条目
    const items: PoolGenItem[] = parsed.map(p => {
      const idx = p.replaceTarget;
      if (idx !== undefined && idx >= 1 && idx <= existing.length) {
        const tgt = existing[idx - 1];
        return {
          type: p.type,
          content: p.content,
          // 替换行规则预填：AI 未给规则时回退原条目规则，结果行所见即注入所写
          rule: p.rule || tgt.rule,
          replaceTargetId: tgt.id,
          replaceOriginal: renderPoolEntryLine(tgt),
        };
      }
      return { type: p.type, content: p.content, rule: p.rule };
    });
    if (!items.length) {
      toastr.error(t`未解析出条目,请检查模型输出`);
    }
    return items;
  } catch (e) {
    if ((e as Error)?.name === 'AbortError') return [];
    console.error('[Choice] pool generation failed', e);
    toastr.error(t`条目生成失败:${e instanceof Error ? e.message : String(e)}`);
    return [];
  } finally {
    poolGenController = null;
    poolGenState.loading = false;
  }
}

export function cancelPoolGen() {
  poolGenController?.abort();
  // 同 cancelGeneration：状态复位交给 generatePoolEntries 的 finally（微任务紧随执行），
  // 避免取消后立即再次生成时旧 finally 覆盖新池生成的 loading/controller。
}
