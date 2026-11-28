import toastr from 'toastr';
import '@/theme.css';
import '@/global.css';
import { initPanelMount } from '@/core/panel-mount';
import { initWandMenu } from '@/core/wand-menu';
import { resetWICache } from '@/core/generator';
import { syncDiceContractPrompt, clearPendingTurn, flushPendingTurnMarker } from '@/core/dice-contract';
import { syncKnowledgeMainPrompt } from '@/core/knowledge-main-inject';
import { pinia } from '@/pinia';
import { useCharacterSettingsStore } from '@/store/character-settings';
import { useChatSettingsStore } from '@/store/chat-settings';
import { useGlobalSettingsStore } from '@/store/global-settings';
import { eventSource, event_types } from '@sillytavern/scripts/events';
import FloatingRoot from '@/components/FloatingRoot.vue';

function initFloatingApp() {
  const $root = $('<div id="choice-floating-root">').appendTo(document.body);
  const app = createApp(FloatingRoot);
  app.use(pinia);
  app.config.globalProperties.t = t;
  app.mount($root[0]);
}

$(() => {
  setActivePinia(pinia);

  // 逐项隔离初始化：单个 store/入口失败（如一张坏角色卡炸掉 Zod parse）不应连带
  // 整扩展 UI 全灭——悬浮球/魔棒/面板各自独立挂载，缺谁补谁
  const step = (name: string, fn: () => void) => {
    try {
      fn();
    } catch (error) {
      console.error(`[Choice] init ${name} failed`, error);
      toastr.error(t`Choice ${name}初始化失败: ${error instanceof Error ? error.message : String(error)}`);
    }
  };

  step('设置 store', () => {
    useCharacterSettingsStore();
    useChatSettingsStore();
  });

  // 世界书缓存失效：世界书被保存/设置变动时立刻作废缓存（键含聊天指纹但不含世界书内容，
  // 不失效会让刚改完的书在 TTL 内仍用旧分桶）。CHAT_CHANGED 的清理由 panel-mount 负责。
  step('世界书缓存失效', () => {
    eventSource.on(event_types.WORLDINFO_UPDATED, () => resetWICache());
    eventSource.on(event_types.WORLDINFO_SETTINGS_UPDATED, () => resetWICache());
  });

  // 判定契约（v67）：正文 AI 常驻说明「消息开头的 HTML 注释是骰子裁定指令」。
  // 立即同步一次 + watch 开关；常驻契约槽不随聊天切换变化，无需挂 CHAT_CHANGED。
  // 事件名已核对酒馆源码（script.js:3477 emit）。挂起判定回写：玩家消息入 chat
  // （MESSAGE_SENT）时把判定注释前插进该消息——时序早于 Generate 的提示词构建
  // （script.js:4394 sendMessageAsUser 先行、5858 emit 后才组装），回写必然被本次请求读到。
  step('判定契约', () => {
    const gs = useGlobalSettingsStore();
    clearPendingTurn();
    syncDiceContractPrompt();
    watch(
      () => [gs.settings.dice.enabled, gs.settings.dice.main_ai_awareness] as const,
      ([enabled, awareness]) => {
        syncDiceContractPrompt();
        // 开关关闭时同步撤下挂起判定，防残留注释在下次发送时误回写
        if (!enabled || !awareness) {
          clearPendingTurn();
        }
      },
    );
    eventSource.on(event_types.MESSAGE_SENT, (chatId: number) => flushPendingTurnMarker(chatId));
  });

  // 知识边界正文注入：报告是聊天级 reactive 数据，分析落库与手动编辑都会触发
  // deep watch；切聊天由 CHAT_CHANGED 的 store reload 触发，那里再显式同步一次，
  // 避免 reload 与 watcher 之间的一瞬窗口把旧报告挂进新聊天。
  step('知识边界正文注入', () => {
    const gs = useGlobalSettingsStore();
    const cs = useChatSettingsStore();
    syncKnowledgeMainPrompt();
    watch(
      () => [
        gs.settings.knowledge.enabled,
        gs.settings.knowledge.inject_main_enabled,
        gs.settings.knowledge.inject_main_max_entries,
        gs.settings.knowledge.inject_main_char_budget,
        cs.settings.knowledge_report,
      ],
      () => syncKnowledgeMainPrompt(),
      { deep: true },
    );
  });

  try {
    eventSource.on(event_types.CHAT_CHANGED, () => {
      try {
        useCharacterSettingsStore().reload();
        useChatSettingsStore().reload();
        // 换聊天清空挂起判定：判定归属旧聊天的回合，跨聊天误挂会污染新聊天首楼
        clearPendingTurn();
        // store 已同步到新聊天，正文注入跟着切到新报告（旧槽内容必须立刻换掉）
        syncKnowledgeMainPrompt();
      } catch (error) {
        console.error('[Choice] store reload on CHAT_CHANGED failed', error);
      }
    });
    eventSource.on(event_types.CHARACTER_PAGE_LOADED, () => {
      try {
        useCharacterSettingsStore().reload();
      } catch (error) {
        console.error('[Choice] store reload on CHARACTER_PAGE_LOADED failed', error);
      }
    });
  } catch (error) {
    console.error('[Choice] event subscription failed', error);
  }

  step('悬浮球', initFloatingApp);
  step('魔棒菜单', initWandMenu);
  step('主面板', initPanelMount);
});
