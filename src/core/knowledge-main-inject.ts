/**
 * 知识边界注入正文生成（酒馆主生成）：用 setExtensionPrompt 把认知边界记录挂进宿主的
 * 提示词管线，压住正文里的全知叙述（不会新增 API 请求，只是主请求多一段输入）。
 *
 * 与选项注入的分工：选项注入约束「接下来能选什么」，本模块约束「正文怎么写」。
 * 正文由酒馆负责生成，扩展只能往它的提示词插槽写文本、拿不到返回；因此报告只作参考，
 * 渲染用 prose 口径（只约束 {{user}} 的判断与行动，不限制叙述视角）。
 *
 * 同步语义：报告是聊天级数据，切聊天 / 分析落库 / 手动编辑 / 开关与预算变化都要重挂。
 * 统一由 index.ts 的一个 deep watch 驱动（报告是 reactive，落库与手动编辑都会触发）；
 * setExtensionPrompt 是全局单例槽，关闭、停用或报告无约束项时置空串撤销。
 */

import { ref } from 'vue';
import {
  extension_prompt_roles,
  extension_prompt_types,
  setExtensionPrompt,
  substituteParams,
} from '@sillytavern/script';
import { renderKnowledgeMainInjection, type KnowledgeInjectionResult } from '@/core/knowledge-injection';
import { useChatSettingsStore } from '@/store/chat-settings';
import { useGlobalSettingsStore } from '@/store/global-settings';

const PROMPT_KEY = 'choice_knowledge_main';
/** 与骰子契约同款落点：IN_CHAT、depth 4、system。两条宿主提示词构建路径
 *  （文本补全 script.js / 聊天补全 openai.js）都消费 IN_CHAT 深度注入，
 *  深度取近端但不贴到最后一条，避免压过场景指令。 */
const PROMPT_DEPTH = 4;

/** 调试页展示用：最近一次正文注入的实际形态（与选项注入分开显示）。 */
export const lastKnowledgeMainInjection = ref<KnowledgeInjectionResult | null>(null);

function clearPrompt(): void {
  setExtensionPrompt(
    PROMPT_KEY,
    '',
    extension_prompt_types.IN_CHAT,
    PROMPT_DEPTH,
    false,
    extension_prompt_roles.SYSTEM,
  );
}

/** 按当前设置与报告同步正文注入槽。幂等，可任意频次调用。 */
export function syncKnowledgeMainPrompt(): void {
  try {
    const gs = useGlobalSettingsStore();
    const knowledge = gs.settings.knowledge;
    if (!knowledge.enabled || !knowledge.inject_main_enabled) {
      lastKnowledgeMainInjection.value = null;
      clearPrompt();
      return;
    }
    const report = useChatSettingsStore().settings.knowledge_report;
    const result = renderKnowledgeMainInjection(report, {
      maxEntries: knowledge.inject_main_max_entries,
      charBudget: knowledge.inject_main_char_budget,
    });
    if (!result.block) {
      // 报告为空或只有已知项：没有约束可注入，清掉旧槽防陈旧内容跨报告残留
      lastKnowledgeMainInjection.value = null;
      clearPrompt();
      return;
    }
    // 调试页会跨多次同步读取：条目对象可能被后续编辑原地修改，浅拷贝一份冻结展示
    lastKnowledgeMainInjection.value = { ...result, chosen: result.chosen.map(e => ({ ...e })) };
    setExtensionPrompt(
      PROMPT_KEY,
      substituteParams(result.block),
      extension_prompt_types.IN_CHAT,
      PROMPT_DEPTH,
      false,
      extension_prompt_roles.SYSTEM,
    );
  } catch (error) {
    console.warn('[Choice] 知识边界正文注入失败', error);
  }
}
