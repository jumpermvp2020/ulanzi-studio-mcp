import { Controller } from './controller.js';
import { configuredComposerShortcut, configuredDictationShortcut, configuredQueuedSteerShortcut, executeSystemAction } from './system_actions.js';
import { randomUUID } from 'node:crypto';
import { executeCodexAction } from './codex_actions.js';

const CODEX_DIAGNOSTIC_REASONS = new Set(['window_unavailable', 'scan_incomplete', 'observation_failed', 'focus_unavailable', 'focus_not_unique_in_tree', 'focus_not_confirmed', 'value_not_settable', 'settable_query_failed', 'window_changed', 'focus_changed', 'deadline', 'recording_marker_present', 'recording_active', 'composer_not_found', 'multiple_composers', 'composer_not_focused', 'composer_disabled', 'cancel_scan_unavailable', 'cancel_target_not_found', 'cancel_target_multiple', 'cancel_target_unavailable_or_window_changed', 'cancel_press_failed']);
const CODEX_DICTATION_SEND_REASONS = new Set([
  'dictation_idle', 'dictation_target_unavailable', 'dictation_accessibility_unavailable',
  'dictation_snapshot_unavailable', 'dictation_state_unavailable', 'dictation_window_changed',
  'dictation_recorder_unavailable', 'dictation_focus_changed', 'dictation_phase_unavailable',
  'dictation_guard_changed', 'dictation_press_unconfirmed', 'dictation_window_unavailable',
  'dictation_original_window_not_focused', 'dictation_target_missing', 'dictation_transcript_pending',
  'dictation_steer_target_changed', 'dictation_steer_unavailable', 'dictation_steer_shortcut_unavailable',
  'dictation_steer_focus_changed', 'dictation_steer_guard_changed',
]);
const CODEX_DICTATION_TRANSIENT_STATE_REASONS = new Set([
  'dictation_snapshot_unavailable', 'dictation_state_unavailable',
  'dictation_recorder_unavailable', 'dictation_accessibility_unavailable',
]);
const CODEX_DICTATION_PHASE_DETAILS = new Set([
  'controls_conflict', 'start_missing', 'start_ambiguous', 'start_disabled',
  'composer_missing', 'composer_ambiguous', 'composer_disabled',
]);
const CODEX_RECORDER_DETAILS = new Set(['target_changed', 'not_bound', 'snapshot_unavailable', 'buttons_not_unique', 'buttons_identical', 'window_changed', 'deadline', 'buttons_changed', 'partial_binding']);
for (const detail of [...CODEX_RECORDER_DETAILS, 'unknown', 'modal_or_scan_unavailable']) CODEX_RECORDER_DETAILS.add(`final_${detail}`);
const CODEX_DICTATION_PHASES = new Set(['idle', 'starting', 'recording', 'transcribing', 'unknown']);
const CODEX_DICTATION_REQUEST_STAGES = {
  codexDictationToggle: 'toggle',
  codexDictationState: 'state',
  codexDictationCancel: 'cancel',
  codexDictationSend: 'send',
  codexDictationStopForSteer: 'stop-for-steer',
  codexDictationSteer: 'steer',
  codexDictationRelease: 'release',
};
const CODEX_TERMINAL_EFFECTS = new Set(['codex.submit', 'codex.steer', 'dictation.cancel']);
const CODEX_TRANSCRIPTION_TIMEOUT_MS = 30_000;
const CODEX_EFFECT_DISCARDED = Symbol('codex-effect-discarded');
const CODEX_DICTATION_WAIT_INTERRUPTED = Symbol('codex-dictation-wait-interrupted');
for (const reason of ['stop_ancestor_missing', 'stop_ancestor_role', 'stop_scope_boundary', 'stop_tree_incomplete', 'stop_node_role', 'stop_node_observation', 'stop_ambiguous', 'stop_disabled', 'stop_classes_missing', 'stop_window_changed', 'stop_focus_changed', 'stop_not_found', 'stop_deadline']) CODEX_DIAGNOSTIC_REASONS.add(reason);
for (const reason of ['composer_focus_deadline', 'composer_focus_cycle', 'composer_focus_role_unknown', 'composer_focus_unrelated', 'composer_focus_interactive', 'composer_focus_other_field', 'composer_focus_hidden_unknown', 'composer_focus_hidden', 'composer_focus_parent_missing', 'composer_focus_depth']) CODEX_DIAGNOSTIC_REASONS.add(reason);
for (const reason of ['recover_modal_unknown', 'recover_modal_present', 'recover_composer_missing', 'recover_composer_ambiguous', 'recover_recording_active', 'recover_composer_unavailable', 'recover_focus_changed', 'recover_tree_incomplete', 'recover_deadline', 'recover_observation_failed', 'recover_webarea_missing', 'recover_editor_unrelated', 'recover_value_unavailable', 'recover_focus_unavailable', 'recover_focus_unconfirmed', 'recover_composer_changed']) CODEX_DIAGNOSTIC_REASONS.add(reason);
const SUBMIT_DIAGNOSTIC_VALUES = {
  focus_role: ['text_area', 'text_field', 'web_area', 'other'],
  focus_relation: ['descendant', 'ancestor', 'unrelated', 'unknown'],
};
// The native helper emits only these fixed, non-content Telegram failure
// stages. Never pass arbitrary helper data into the persistent diagnostics.
const TELEGRAM_DIAGNOSTIC_REASONS = new Set([
  'snapshot-unknown', 'snapshot-role', 'snapshot-children', 'snapshot-incomplete', 'snapshot-timeout',
  'composer-unknown', 'composer-window', 'composer-none', 'composer-ambiguous', 'composer-window-changed', 'composer-focus-set', 'composer-focus-verify', 'composer-pid', 'composer-value', 'composer-timeout',
  'wheel-window', 'wheel-focus', 'wheel-role', 'wheel-focused', 'wheel-editor-frame', 'wheel-geometry', 'wheel-hit', 'wheel-hit-pid', 'wheel-hit-role', 'wheel-hit-control', 'wheel-window-changed', 'wheel-focus-changed', 'wheel-timeout', 'wheel-event',
  'scroll-modal', 'scroll-snapshot-incomplete', 'scroll-snapshot-role', 'scroll-snapshot-children', 'scroll-editor-ambiguous', 'scroll-window-frame', 'scroll-editor-frame', 'scroll-bar-missing', 'scroll-bar-ambiguous', 'scroll-bar-settable', 'scroll-bar-value', 'scroll-window-changed', 'scroll-write', 'scroll-no-change',
]);
// Native details are explicitly allowlisted; never persist helper payloads or arbitrary errors.
const MATTERMOST_DIAGNOSTIC_OPERATIONS = new Set([
  'mattermostChannelNavigate',
  'mattermostMessageFocus',
  'mattermostMessageNavigate',
  'mattermostOpenThread',
  'mattermostThreadScroll',
  'mattermostThreadValidate',
  'mattermostThreadsOpen',
  'mattermostThreadsScroll',
  'mattermostThreadsBack',
  'mattermostAreaState',
  'mattermostComposerFocus',
  'mattermostComposerState',
  'mattermostComposerClear',
  'mattermostComposerRelease',
  'mattermostComposerShortcut',
  'mattermostComposerSubmit',
]);
const MATTERMOST_DIAGNOSTIC_ERRORS = new Set([
  'mattermost-area-unknown',
  'mattermost-channel-unchanged',
  'mattermost-composer-changed',
  'mattermost-composer-clear-precondition',
  'mattermost-composer-clear-unconfirmed',
  'mattermost-composer-focus',
  'mattermost-composer-unavailable',
  'mattermost-event-unavailable',
  'mattermost-focus-changed',
  'mattermost-focus-unavailable',
  'mattermost-focus-unchanged',
  'mattermost-invalid-direction',
  'mattermost-message-focus-unavailable',
  'mattermost-message-region-unavailable',
  'mattermost-modifier-held',
  'mattermost-reply-unavailable',
  'mattermost-request-expired',
  'mattermost-shortcut-unavailable',
  'mattermost-submit-unavailable',
  'mattermost-submit-unconfirmed',
  'mattermost-thread-absent',
  'mattermost-thread-after-anchor',
  'mattermost-thread-after-focus',
  'mattermost-thread-after-root',
  'mattermost-thread-container',
  'mattermost-thread-content',
  'mattermost-thread-direction',
  'mattermost-thread-focus',
  'mattermost-thread-pointer',
  'mattermost-thread-scroll-target',
  'mattermost-thread-scroll-unavailable',
  'mattermost-thread-tree-incomplete',
  'mattermost-thread-tree-limit',
  'mattermost-thread-tree-timeout',
  'mattermost-thread-unavailable',
  'mattermost-thread-unchanged',
  'mattermost-thread-unconfirmed',
  'mattermost-thread-window',
  'mattermost-threads-return-unavailable',
  'mattermost-threads-return-unconfirmed',
  'mattermost-threads-scroll-unchanged',
  'mattermost-threads-scroll-unconfirmed',
  'mattermost-threads-unavailable',
  'mattermost-threads-unconfirmed',
  'mattermost-window-unavailable',
]);
const TELEGRAM_DIAGNOSTIC_OPERATIONS = new Set(['telegramScroll', 'telegramSubmit', 'telegramClear', 'telegramFocusComposer', 'telegramDraftState', 'telegramVerifyComposer']);
const CANCEL_DIAGNOSTIC_VALUES = {
  manual_set: ['not_attempted', 'success', 'unsupported', 'cannot_complete', 'other_error'],
  enhanced_set: ['not_attempted', 'success', 'already_enabled', 'unsupported', 'cannot_complete', 'other_error', 'cached_success', 'cached_already_enabled', 'cached_unsupported', 'cached_cannot_complete', 'cached_other_error'],
  tree_scan: ['complete', 'incomplete', 'timeout', 'limit', 'window_changed'],
  scan_issue: ['hidden', 'role', 'button_label', 'children'],
  web_area: ['yes', 'no', 'unknown'], button: ['yes', 'no', 'unknown'],
  button_label: ['yes', 'no', 'unknown'], cancel_label: ['yes', 'no', 'unknown'], cancel_enabled: ['yes', 'no', 'unknown'],
};

function recordingDeliveryError(result, fallback) {
  if (result?.outcome === 'not_sent' && ['buttons_changed', 'final_buttons_changed'].includes(result.recorderDetail)) {
    return 'Панель диктовки изменилась. Проверьте запись в Codex, завершите её кнопкой 1 и отправьте готовый текст.';
  }
  return result?.error || fallback;
}

export function appKind(bundleId) {
  if (bundleId === 'com.openai.codex') return 'codex';
  if (bundleId === 'com.google.Chrome') return 'chrome';
  if (bundleId === 'com.apple.Safari') return 'safari';
  if (bundleId === 'ru.yandex.desktop.music') return 'yandex-music';
  if (bundleId === 'ru.keepcoder.Telegram') return 'telegram';
  if (bundleId === 'Mattermost.Desktop') return 'mattermost';
  return 'other';
}

// Serial queues preserve gesture ordering across asynchronous process requests.
export class ControlRuntime {
  constructor({ system, focus = system, picker, dictationShortcut = configuredDictationShortcut, codexDictationToken = randomUUID, codexDictationWait = ms => new Promise(resolve => setTimeout(resolve, ms)), codexDictationTimeoutMs = 5000, composerShortcut = configuredComposerShortcut, queuedSteerShortcut = configuredQueuedSteerShortcut, notify, indicator = { set() {}, close() {} }, timers, now = () => Date.now(), diagnostic = () => {} }) {
    this.system = system;
    this.focus = focus;
    this.notify = notify;
    this.now = now;
    this.timers = timers || globalThis;
    this.diagnostic = diagnostic;
    this.rawButtons = new Map();
    this.rawDial = null;
    this.pendingTimings = new Set();
    this.indicator = indicator;
    this.currentContext = null;
    this.events = Promise.resolve();
    this.effects = Promise.resolve();
    this.queuedCodexRotation = null;
    this.mattermostMessageRotationRun = null;
    this.submitFailureGeneration = 0;
    this.controlGeneration = 0;
    this.switcherGeneration = 0;
    this.failedSwitcherGeneration = null;
    this.switcherTimer = null;
    this.browserFocusGeneration = 0;
    this.browserFocusReady = false;
    this.browserPageFocusWarningShown = false;
    this.mattermostZoneGeneration = 0;
    this.mattermostConfirmedZone = 'chats';
    this.mattermostVoice = null;
    this.picker = picker;
    this.displayedChatRow = null;
    this.dictationShortcut = dictationShortcut;
    this.codexDictationToken = codexDictationToken;
    this.codexDictationWait = codexDictationWait;
    this.codexDictationTimeoutMs = codexDictationTimeoutMs;
    this.composerShortcut = composerShortcut;
    this.queuedSteerShortcut = queuedSteerShortcut;
    this.dictation = null;
    this.codexDictationIntent = null;
    this.codexDictationGestureGeneration = 0;
    this.codexDictationPhaseWaiters = new Set();
    this.codexPendingRelease = null;
    this.telegramAwaitingTranscription = null;
    this.controller = new Controller({ emit: effect => this.enqueueEffect(effect), timers, now });
  }

  enqueueEffect(effect) {
    const codexTerminal = effect.context?.app === 'codex' && CODEX_TERMINAL_EFFECTS.has(effect.type);
    if (codexTerminal || (effect.context?.app === 'codex' && effect.type === 'dictation.toggle')) {
      effect.codexDictationGestureGeneration = ++this.codexDictationGestureGeneration;
      for (const interrupt of this.codexDictationPhaseWaiters) interrupt();
    }
    if (effect.context?.app === 'codex' && effect.type === 'dictation.toggle') {
      if (!this.codexDictationIntent || this.codexDictationIntent.plannedFinished) this.codexDictationIntent = { plannedStarted: false, plannedFinished: false };
      effect.codexDictationIntent = this.codexDictationIntent;
      if (effect.codexDictationIntent.plannedStarted) effect.codexDictationIntent.plannedFinished = true;
      else effect.codexDictationIntent.plannedStarted = true;
    } else if (codexTerminal) {
      effect.codexDictationIntent = this.codexDictationIntent;
      if (effect.type === 'dictation.cancel' && effect.codexDictationIntent?.completedBy &&
          this.dictation?.codex && this.dictation.intent === effect.codexDictationIntent && this.dictation.uncertain) effect.codexRecovery = true;
      if (effect.codexDictationIntent) effect.codexDictationIntent.plannedFinished = true;
    }
    // Mattermost intentionally supports only chat/message navigation. Reject
    // stale or unexpected effects before they can reach its native helper.
    if (effect.type.startsWith('mattermost.') &&
        (effect.type !== 'mattermost.zone' && effect.type !== 'mattermost.rotate' ||
         !['chats', 'messages'].includes(effect.zone) ||
         (effect.type === 'mattermost.zone' &&
          !((effect.previousZone === 'chats' && effect.zone === 'messages') ||
            (effect.previousZone === 'messages' && effect.zone === 'chats'))))) return;
    // Discard buffered actions from a profile that disconnected or reset.
    const controlGeneration = effect.context?.app === 'codex' || effect.type === 'music.previous' ||
      effect.type.startsWith('mattermost.') ? this.controlGeneration : null;
    if (effect.type === 'mattermost.zone' || effect.type === 'mattermost.threads') effect.mattermostZoneGeneration = ++this.mattermostZoneGeneration;
    else if (effect.type.startsWith('mattermost.')) effect.mattermostZoneGeneration = this.mattermostZoneGeneration;
    if (effect.type === 'switcher.open') {
      this.clearSwitcherTimer();
      effect.switcherGeneration = ++this.switcherGeneration;
    } else if (effect.type.startsWith('switcher.')) {
      effect.switcherGeneration = this.switcherGeneration;
      if (effect.type === 'switcher.cancel' || effect.type === 'switcher.select') this.clearSwitcherTimer();
    }
    if (effect.type === 'chrome.focusPage') {
      effect.browserFocusGeneration = ++this.browserFocusGeneration;
      this.browserFocusReady = false;
      this.browserPageFocusWarningShown = false;
    } else if (effect.type === 'chrome.zone' && effect.zone === 'tabs') {
      this.browserFocusGeneration += 1;
      this.browserFocusReady = false;
      effect.browserModeGeneration = this.browserFocusGeneration;
      // Do not let a slow previous page action delay the visible change.
      // The helper only renders this indicator for a foreground browser.
      if (this.currentContext?.browserProfile && ['chrome', 'safari'].includes(this.currentContext.app) && this.controller.mode !== 'switcher') {
        this.indicator.set('chrome-tabs');
        effect.browserZoneDisplayed = true;
      }
    } else if ((effect.type === 'chrome.zone' && ['page', 'adjust'].includes(effect.zone)) ||
        (effect.context?.browserProfile && ['chrome.pageMove', 'chrome.pageActivate', 'browser.adjust'].includes(effect.type))) {
      effect.browserFocusGeneration = this.browserFocusGeneration;
    } else if (effect.context?.browserProfile && ['chrome.previousTab', 'chrome.nextTab'].includes(effect.type)) {
      effect.browserModeGeneration = this.browserFocusGeneration;
    }
    // Each message step keeps its own native request. If the user reverses
    // the wheel, discard only pending steps in the opposite direction; an
    // in-flight step is left alone. Other actions form ordering barriers.
    if (effect.type === 'mattermost.rotate' && effect.zone === 'messages' && ['left', 'right'].includes(effect.direction)) {
      let run = this.mattermostMessageRotationRun;
      if (run && (run.context?.pid !== effect.context?.pid || run.context?.bundleId !== effect.context?.bundleId ||
          run.context?.app !== effect.context?.app || run.context?.mattermostProfile !== effect.context?.mattermostProfile ||
          run.context?.systemSwitcherOnly !== effect.context?.systemSwitcherOnly ||
          run.context?.browserProfile !== effect.context?.browserProfile || run.context?.telegramProfile !== effect.context?.telegramProfile ||
          run.controlGeneration !== controlGeneration || run.zoneGeneration !== effect.mattermostZoneGeneration)) run = null;
      if (run && run.direction !== effect.direction) { run.cancelled = true; run = null; }
      if (!run) run = { direction: effect.direction, context: effect.context, controlGeneration, zoneGeneration: effect.mattermostZoneGeneration, cancelled: false };
      this.mattermostMessageRotationRun = run;
      effect.mattermostMessageRotationRun = run;
    } else {
      this.mattermostMessageRotationRun = null;
    }
    // Coalesce only adjacent pending wheel turns in scrollable thread areas.
    // A reversal replaces the pending movement rather than extending its backlog.
    if (effect.type === 'mattermost.rotate' && ['thread', 'globalThreads'].includes(effect.zone) && ['left', 'right'].includes(effect.direction)) {
      const queued = this.queuedMattermostRotation;
      if (queued && queued.zone === effect.zone && queued.context?.pid === effect.context?.pid &&
          queued.context?.bundleId === effect.context?.bundleId && queued.context?.app === effect.context?.app &&
          queued.context?.mattermostProfile === effect.context?.mattermostProfile &&
          queued.context?.systemSwitcherOnly === effect.context?.systemSwitcherOnly &&
          queued.context?.browserProfile === effect.context?.browserProfile &&
          queued.context?.telegramProfile === effect.context?.telegramProfile &&
          queued.mattermostControlGeneration === controlGeneration && queued.mattermostZoneGeneration === effect.mattermostZoneGeneration) {
        queued.steps = queued.direction === effect.direction ? Math.min(3, queued.steps + 1) : 1;
        queued.direction = effect.direction;
        return;
      }
      effect.steps = 1;
      effect.mattermostControlGeneration = controlGeneration;
      this.queuedMattermostRotation = effect;
    } else {
      this.queuedMattermostRotation = null;
    }
    const isCodexDelivery = effect.type === 'codex.submit' || effect.type === 'codex.steer';
    // Distinct button taps are serialized like the other effects. If an
    // earlier send fails, already-buffered taps must not silently retry it.
    const submitGeneration = this.submitFailureGeneration;
    if (effect.type === 'codex.rotate') {
      const queued = this.queuedCodexRotation;
      if (queued && queued.direction === effect.direction && queued.context?.pid === effect.context?.pid) {
        queued.steps = Math.min(100, queued.steps + 1);
        return;
      }
      effect.steps = 1;
      this.queuedCodexRotation = effect;
    } else {
      // Preserve ordering around actions such as opening or sending a chat.
      this.queuedCodexRotation = null;
    }
    this.effects = this.effects.then(async () => {
      if (controlGeneration !== null && controlGeneration !== this.controlGeneration) return;
      if (effect.codexRecovery && (!this.dictation?.codex || this.dictation.intent !== effect.codexDictationIntent || !this.dictation.uncertain)) return;
      if (!effect.codexRecovery && ['send', 'steer', 'cancel'].includes(effect.codexDictationIntent?.completedBy)) return;
      if (effect.codexDictationIntent?.completedBy === 'stop' && codexTerminal) {
        if (effect.codexDictationIntent.postStopConsumed) return;
        effect.codexDictationIntent.postStopConsumed = true;
      }
      if (this.queuedMattermostRotation === effect) this.queuedMattermostRotation = null;
      if (effect.mattermostMessageRotationRun?.cancelled) return;
      if (effect.mattermostZoneGeneration !== undefined && effect.mattermostZoneGeneration !== this.mattermostZoneGeneration) return;
      if (effect.switcherGeneration !== undefined && effect.switcherGeneration === this.failedSwitcherGeneration) return;
      if (this.queuedCodexRotation === effect) this.queuedCodexRotation = null;
      if (isCodexDelivery && submitGeneration !== this.submitFailureGeneration) {
        this.diagnostic('submit-skipped', { kind: 'previous-failure' });
        return;
      }
      if (effect.browserModeGeneration !== undefined && effect.browserModeGeneration !== this.browserFocusGeneration) return;
      this.diagnostic('effect', { type: effect.type });
      if (effect.type === 'chrome.focusPage') {
        if (effect.browserFocusGeneration !== this.browserFocusGeneration) return;
        await executeSystemAction(effect, payload => this.system.request(payload));
        if (effect.browserFocusGeneration === this.browserFocusGeneration) this.browserFocusReady = true;
        return;
      }
      if (effect.browserFocusGeneration !== undefined &&
          (effect.browserFocusGeneration !== this.browserFocusGeneration || !this.browserFocusReady)) return;
      if (effect.type === 'chrome.zone') {
        if (!effect.browserZoneDisplayed && this.currentContext?.browserProfile && ['chrome', 'safari'].includes(this.currentContext.app) && this.controller.mode !== 'switcher') this.indicator.set(`chrome-${effect.zone}`);
        return;
      }
      if (effect.type === 'switcher.open' && (this.dictation?.telegram || this.telegramAwaitingTranscription)) {
        // Check the live foreground: a pending Telegram transcription must
        // not disable the system switcher in every other application.
        // Until the checks finish no native switcher has been opened.
        effect.switcherClosed = true;
        const foreground = await this.context();
        if (foreground.app === 'telegram') {
          const waiting = this.telegramAwaitingTranscription;
          if (!this.dictation?.telegram && waiting?.pid === foreground.pid) {
            const current = await this.telegramRequest({ op: 'telegramDraftState', pid: foreground.pid });
            if (current?.ok && /^[0-9a-f]{64}$/.test(current.digest ?? '') && current.digest !== waiting.digest) {
              this.telegramAwaitingTranscription = null;
            }
          }
          if (this.dictation?.telegram || this.telegramAwaitingTranscription) {
            // Nothing was opened, so discard queued moves and release mode.
            throw new Error('Сначала завершите диктовку и дождитесь текста.');
          }
        }
        effect.switcherClosed = false;
      }
      if (effect.type === 'switcher.open' && this.currentContext?.browserProfile) this.indicator.set('hide');
      if (effect.type === 'mode.changed') { this.updateIndicator(); return this.notify(effect.mode === 'navigation' ? 'Навигация по элементам' : 'Обычный режим'); }
      if (effect.type.startsWith('mattermost.')) {
        const context = effect.context;
        if (!context?.mattermostProfile || context.app !== 'mattermost' || context.bundleId !== 'Mattermost.Desktop' ||
            !Number.isInteger(context.pid) || context.pid <= 0 || this.currentContext?.pid !== context.pid ||
            !this.currentContext?.mattermostProfile || this.currentContext?.app !== 'mattermost' ||
            this.currentContext?.bundleId !== 'Mattermost.Desktop') {
          if (effect.type === 'mattermost.zone' && this.controller.mattermostPid === context?.pid) this.controller.mattermostZone = this.mattermostConfirmedZone;
          throw new Error('Откройте Mattermost и повторите действие.');
        }
        const voice = this.mattermostVoice;
        const mattermostStillCurrent = () => controlGeneration === this.controlGeneration &&
          effect.mattermostZoneGeneration === this.mattermostZoneGeneration && this.currentContext?.pid === context.pid &&
          this.currentContext?.mattermostProfile && this.currentContext?.app === 'mattermost';
        const mattermostRequest = async payload => {
          if (!mattermostStillCurrent()) throw new Error('Контекст Mattermost изменился.');
          const result = await this.mattermostSystemRequest({ ...payload, pid: context.pid });
          if (!mattermostStillCurrent()) throw new Error('Контекст Mattermost изменился.');
          if (!result?.ok) throw new Error('Не удалось подтвердить поле ввода Mattermost.');
          return result;
        };
        if (voice && voice.pid !== context.pid) throw new Error('Вернитесь в Mattermost, где началась диктовка.');
        if (this.mattermostConfirmedZone === 'unknown') {
          this.controller.mattermostZone = 'unknown';
          const status = await executeSystemAction({ ...effect, type: 'mattermost.areaState' }, payload => this.mattermostSystemRequest(payload));
          if (!mattermostStillCurrent()) return;
          if (!['chats', 'globalThreads'].includes(status.zone)) throw new Error('Не удалось определить область Mattermost.');
          if (status.zone === 'chats') {
            await executeSystemAction({ ...effect, type: 'mattermost.focusChatNavigation', zone: 'chats', previousZone: 'unknown' }, payload => this.mattermostSystemRequest(payload));
            if (!mattermostStillCurrent()) return;
          }
          this.mattermostConfirmedZone = status.zone;
          this.controller.mattermostZone = status.zone;
          this.notify('Область Mattermost определена. Повторите действие.');
          return;
        }
        if (voice?.phase === 'submitUncertain' && effect.type === 'mattermost.cancelOrClear') {
          this.mattermostVoice = null;
          this.notify('Проверьте сообщение вручную. Повторной отправки не было.');
          return;
        }
        if (effect.type === 'mattermost.submit') {
          let target = this.mattermostVoice;
          if (target?.phase === 'recording') {
            const state = await mattermostRequest({ op: 'mattermostComposerState', token: target.token });
            if (!/^[0-9a-f]{64}$/.test(state.digest ?? '')) throw new Error('Не удалось проверить поле ввода Mattermost.');
            target.digest = state.digest;
            target.phase = 'uncertain';
            await mattermostRequest({ op: 'mattermostComposerShortcut', purpose: 'finish', token: target.token, codes: target.shortcut.codes, presses: 1 });
            this.dictation = null;
            target.phase = 'pending';
            this.notify('Дождитесь расшифровки и нажмите 2 ещё раз.');
            return;
          }
          if (target?.phase === 'pending') {
            const state = await mattermostRequest({ op: 'mattermostComposerState', token: target.token });
            if (!/^[0-9a-f]{64}$/.test(state.digest ?? '')) throw new Error('Не удалось проверить поле ввода Mattermost.');
            if (state.digest === target.digest || state.empty !== false) throw new Error('Дождитесь расшифровки в Mattermost.');
          } else if (target) {
            throw new Error('Проверьте состояние диктовки и сообщения вручную.');
          } else {
            if (this.dictation) throw new Error('Сначала завершите начатую диктовку.');
            if (effect.zone !== this.mattermostConfirmedZone || effect.zone !== this.controller.mattermostZone) throw new Error('Не удалось определить область Mattermost.');
            const zone = effect.zone === 'chats' ? 'messages' : effect.zone;
            if (!['messages', 'thread'].includes(zone)) throw new Error('Не удалось определить поле ввода Mattermost.');
            const focused = await mattermostRequest({ op: 'mattermostComposerFocus', zone });
            if (typeof focused.token !== 'string' || !/^[0-9a-f-]{36}$/i.test(focused.token) || typeof focused.empty !== 'boolean') throw new Error('Не удалось проверить поле ввода Mattermost.');
            if (focused.empty) return;
            if (effect.mattermostZoneGeneration !== this.mattermostZoneGeneration || this.currentContext?.pid !== context.pid || !this.currentContext?.mattermostProfile) return;
            target = { pid: context.pid, zone, token: focused.token, phase: 'ready' };
            this.mattermostVoice = target;
          }
          target.phase = 'submitUncertain';
          if (!mattermostStillCurrent()) throw new Error('Контекст Mattermost изменился.');
          const result = await this.mattermostSystemRequest({ op: 'mattermostComposerSubmit', pid: context.pid, zone: target.zone, token: target.token });
          if (!mattermostStillCurrent()) throw new Error('Проверьте сообщение Mattermost вручную.');
          if (!result?.ok || result.via !== 'composer-cleared') throw new Error('Не удалось подтвердить отправку Mattermost. Проверьте сообщение вручную.');
          this.mattermostVoice = null;
          return;
        }
        if (voice?.phase === 'pending') {
          const state = await mattermostRequest({ op: 'mattermostComposerState', token: voice.token });
          if (!/^[0-9a-f]{64}$/.test(state.digest ?? '') || state.digest === voice.digest) {
            if (effect.type === 'mattermost.cancelOrClear') {
              voice.phase = 'uncertain';
              await mattermostRequest({ op: 'mattermostComposerShortcut', purpose: 'cancel', token: voice.token, codes: [53], presses: 1 });
              this.mattermostVoice = null;
              this.dictation = null;
              try { await this.mattermostSystemRequest({ op: 'mattermostComposerRelease', pid: context.pid, token: voice.token }); } catch {}
              this.notify('Отмена запрошена. Проверьте завершение диктовки.');
              return;
            }
            if (effect.type === 'mattermost.zone') this.controller.mattermostZone = this.mattermostConfirmedZone;
            throw new Error('Дождитесь завершения диктовки в Mattermost.');
          }
          this.mattermostVoice = null;
        }
        if (effect.type === 'mattermost.dictation') {
          const active = this.mattermostVoice;
          if (active) {
            if (active.phase !== 'recording' || !this.dictation?.mattermost) throw new Error('Проверьте состояние диктовки вручную.');
            const state = await mattermostRequest({ op: 'mattermostComposerState', token: active.token });
            if (!/^[0-9a-f]{64}$/.test(state.digest ?? '')) throw new Error('Не удалось проверить поле ввода Mattermost.');
            active.digest = state.digest;
            active.phase = 'uncertain';
            await mattermostRequest({ op: 'mattermostComposerShortcut', purpose: 'finish', token: active.token, codes: active.shortcut.codes, presses: 1 });
            active.phase = 'pending';
            this.dictation = null;
            return;
          }
          if (this.dictation) throw new Error('Сначала завершите начатую диктовку.');
          if (effect.zone !== this.mattermostConfirmedZone || effect.zone !== this.controller.mattermostZone) throw new Error('Не удалось определить область Mattermost.');
          const shortcut = await this.dictationShortcut();
          if (!Array.isArray(shortcut?.codes) || shortcut.codes.length < 1 || shortcut.codes.length > 5 ||
              shortcut.codes.some(code => !Number.isInteger(code) || code < 0 || code >= 128 || [36, 53, 76].includes(code)) ||
              ![1, 2].includes(shortcut.startPresses)) {
            throw new Error('Сочетание диктовки недоступно или небезопасно.');
          }
          const zone = effect.zone === 'chats' ? 'messages' : effect.zone;
          if (!['messages', 'thread'].includes(zone)) throw new Error('Не удалось определить поле ввода Mattermost.');
          const target = await mattermostRequest({ op: 'mattermostComposerFocus', zone });
          if (typeof target.token !== 'string' || !/^[0-9a-f-]{36}$/i.test(target.token) || !/^[0-9a-f]{64}$/.test(target.digest ?? '')) throw new Error('Не удалось проверить поле ввода Mattermost.');
          if (effect.mattermostZoneGeneration !== this.mattermostZoneGeneration || this.currentContext?.pid !== context.pid || !this.currentContext?.mattermostProfile) return;
          this.mattermostVoice = { pid: context.pid, zone, token: target.token, digest: target.digest, shortcut, phase: 'uncertain' };
          this.dictation = { pid: context.pid, shortcut, mattermost: true };
          await mattermostRequest({ op: 'mattermostComposerShortcut', purpose: 'start', token: target.token, codes: shortcut.codes, presses: shortcut.startPresses });
          this.mattermostVoice.phase = 'recording';
          return;
        }
        if (effect.type === 'mattermost.cancelOrClear' && this.mattermostVoice?.phase === 'recording') {
          const active = this.mattermostVoice;
          const state = await mattermostRequest({ op: 'mattermostComposerState', token: active.token });
          if (!/^[0-9a-f]{64}$/.test(state.digest ?? '')) throw new Error('Не удалось проверить поле ввода Mattermost.');
          active.digest = state.digest;
          active.phase = 'uncertain';
          await mattermostRequest({ op: 'mattermostComposerShortcut', purpose: 'cancel', token: active.token, codes: [53], presses: 1 });
          this.mattermostVoice = null;
          this.dictation = null;
          try { await this.mattermostSystemRequest({ op: 'mattermostComposerRelease', pid: context.pid, token: active.token }); } catch {}
          this.notify('Отмена запрошена. Проверьте завершение диктовки.');
          return;
        }
        if (this.mattermostVoice) {
          if (effect.type === 'mattermost.zone') this.controller.mattermostZone = this.mattermostConfirmedZone;
          throw new Error('Сначала завершите диктовку в Mattermost.');
        }
        if (effect.type === 'mattermost.threads') {
          try {
            await executeSystemAction(effect, payload => this.mattermostSystemRequest(payload));
          } catch (error) {
            if (mattermostStillCurrent()) {
              this.mattermostConfirmedZone = 'unknown';
            }
            if (mattermostStillCurrent()) this.controller.mattermostZone = this.mattermostConfirmedZone;
            throw error;
          }
          if (!mattermostStillCurrent()) return;
          this.mattermostConfirmedZone = 'globalThreads';
          this.controller.mattermostZone = 'globalThreads';
          this.indicator.notice?.('Треды');
          return;
        }
        if (effect.type === 'mattermost.zone') {
          if (effect.zone === 'chats' && effect.previousZone === 'messages' &&
              ['chats', 'messages'].includes(this.mattermostConfirmedZone)) {
            this.mattermostConfirmedZone = 'chats';
            this.controller.mattermostZone = 'chats';
            this.indicator.notice?.('Чаты');
            return;
          }
          if (effect.previousZone === 'globalThreads' && this.mattermostConfirmedZone === 'globalThreads') {
            try {
              await executeSystemAction({ ...effect, type: 'mattermost.threadsBack' }, payload => this.mattermostSystemRequest(payload));
            } catch (error) {
              if (mattermostStillCurrent()) {
                this.mattermostConfirmedZone = 'unknown';
              }
              if (mattermostStillCurrent()) this.controller.mattermostZone = this.mattermostConfirmedZone;
              throw error;
            }
            if (!mattermostStillCurrent()) return;
            this.mattermostConfirmedZone = 'unknown';
            this.controller.mattermostZone = 'unknown';
            await executeSystemAction({ ...effect, type: 'mattermost.focusChatNavigation', zone: 'chats', previousZone: 'globalThreads' }, payload => this.mattermostSystemRequest(payload));
            if (!mattermostStillCurrent()) return;
            this.mattermostConfirmedZone = 'chats';
            this.controller.mattermostZone = 'chats';
            this.indicator.notice?.('Чаты');
            return;
          }
          if (effect.zone === 'messages' && effect.previousZone === 'chats' && this.mattermostConfirmedZone === 'chats') {
            try {
              await executeSystemAction({ ...effect, type: 'mattermost.focusMessages' }, payload => this.mattermostSystemRequest(payload));
            } catch (error) {
              if (effect.mattermostZoneGeneration === this.mattermostZoneGeneration && this.currentContext?.pid === context.pid) {
                this.controller.mattermostZone = this.mattermostConfirmedZone;
              }
              throw error;
            }
            if (effect.mattermostZoneGeneration !== this.mattermostZoneGeneration ||
                this.currentContext?.pid !== context.pid || !this.currentContext?.mattermostProfile) return;
            this.mattermostConfirmedZone = 'messages';
            this.controller.mattermostZone = 'messages';
            this.indicator.notice?.('Сообщения');
            return;
          }
          if (effect.zone === 'thread' && effect.previousZone === 'messages' && this.mattermostConfirmedZone === 'messages') {
            try {
              await executeSystemAction({ ...effect, type: 'mattermost.validateThread' }, payload => this.mattermostSystemRequest(payload));
            } catch (error) {
              if (error.code === 'mattermost-thread-absent' && effect.mattermostZoneGeneration === this.mattermostZoneGeneration &&
                  this.currentContext?.pid === context.pid && this.currentContext?.mattermostProfile) {
                try {
                  await executeSystemAction({ ...effect, type: 'mattermost.focusChatNavigation', zone: 'chats', previousZone: 'messages' }, payload => this.mattermostSystemRequest(payload));
                } catch (focusError) {
                  if (effect.mattermostZoneGeneration === this.mattermostZoneGeneration && this.currentContext?.pid === context.pid) {
                    this.controller.mattermostZone = this.mattermostConfirmedZone;
                  }
                  throw focusError;
                }
                if (effect.mattermostZoneGeneration !== this.mattermostZoneGeneration ||
                    this.currentContext?.pid !== context.pid || !this.currentContext?.mattermostProfile) return;
                this.mattermostConfirmedZone = 'chats';
                this.controller.mattermostZone = 'chats';
                this.indicator.notice?.('Чаты');
                return;
              }
              if (effect.mattermostZoneGeneration === this.mattermostZoneGeneration && this.currentContext?.pid === context.pid) {
                this.controller.mattermostZone = this.mattermostConfirmedZone;
              }
              throw error;
            }
            if (effect.mattermostZoneGeneration !== this.mattermostZoneGeneration ||
                this.currentContext?.pid !== context.pid || !this.currentContext?.mattermostProfile) return;
            this.mattermostConfirmedZone = 'thread';
            this.controller.mattermostZone = 'thread';
            this.indicator.notice?.('Тред');
            return;
          }
          if (effect.zone === 'chats' && effect.previousZone === 'thread' && this.mattermostConfirmedZone === 'thread') {
            const previousZone = this.mattermostConfirmedZone;
            try {
              await executeSystemAction({ ...effect, type: 'mattermost.focusChatNavigation', zone: 'chats', previousZone }, payload => this.mattermostSystemRequest(payload));
            } catch (error) {
              if (effect.mattermostZoneGeneration === this.mattermostZoneGeneration && this.currentContext?.pid === context.pid) {
                this.controller.mattermostZone = this.mattermostConfirmedZone;
              }
              throw error;
            }
            if (effect.mattermostZoneGeneration !== this.mattermostZoneGeneration ||
                this.currentContext?.pid !== context.pid || !this.currentContext?.mattermostProfile) return;
            this.mattermostConfirmedZone = 'chats';
            this.controller.mattermostZone = 'chats';
            this.indicator.notice?.('Чаты');
            return;
          }
          this.controller.mattermostZone = this.mattermostConfirmedZone;
          return;
        }
        if (effect.type === 'mattermost.rotate' && ['chats', 'messages', 'thread', 'globalThreads'].includes(effect.zone) &&
            effect.zone === this.mattermostConfirmedZone && effect.zone === this.controller.mattermostZone) {
          return executeSystemAction(effect, payload => this.mattermostSystemRequest(payload));
        }
        if (effect.type === 'mattermost.activate' && effect.zone === 'messages' &&
            this.mattermostConfirmedZone === 'messages' && this.controller.mattermostZone === 'messages') {
          return executeSystemAction(effect, payload => this.mattermostSystemRequest(payload));
        }
        if (effect.type === 'mattermost.cancelOrClear' && !this.dictation && !this.mattermostVoice &&
            effect.zone === this.mattermostConfirmedZone && effect.zone === this.controller.mattermostZone) {
          const zone = effect.zone === 'chats' ? 'messages' : effect.zone;
          if (!['messages', 'thread'].includes(zone)) throw new Error('Не удалось определить поле ввода Mattermost.');
          const target = await this.mattermostSystemRequest({ op: 'mattermostComposerFocus', pid: context.pid, zone });
          if (!target?.ok || typeof target.token !== 'string' || !/^[0-9a-f-]{36}$/i.test(target.token)) throw new Error('Не удалось найти поле ввода Mattermost.');
          if (effect.mattermostZoneGeneration !== this.mattermostZoneGeneration || this.currentContext?.pid !== context.pid || !this.currentContext?.mattermostProfile) return;
          const cleared = await this.mattermostSystemRequest({ op: 'mattermostComposerClear', pid: context.pid, token: target.token });
          if (!cleared?.ok || cleared.empty !== true) throw new Error('Не удалось подтвердить очистку поля Mattermost.');
          return;
        }
        throw new Error('Это действие в Mattermost пока недоступно.');
      }
      if (effect.type.startsWith('telegram.')) {
        const context = effect.context;
        if (!context?.telegramProfile || context.app !== 'telegram' || !Number.isInteger(context.pid) || context.pid <= 0 ||
            this.currentContext?.pid !== context.pid || !this.currentContext?.telegramProfile) return;
        if (this.telegramAwaitingTranscription) {
          if (this.telegramAwaitingTranscription.pid !== context.pid) throw new Error('Вернитесь в Telegram, где началась диктовка.');
          const current = await this.telegramRequest({ op: 'telegramDraftState', pid: context.pid });
          if (!current?.ok || !/^[0-9a-f]{64}$/.test(current.digest ?? '') || current.digest === this.telegramAwaitingTranscription.digest) {
            if (effect.type === 'telegram.cancelOrClear') {
              // A pending request may finish with no text or fail. Escape is
              // sent only to the same foreground process; a failed request
              // must not discard the state. Delivery does not prove that an
              // external transcription has stopped, so never clear a draft.
              await this.telegramEscape(context);
              this.telegramAwaitingTranscription = null;
              this.notify('Ожидание снято. Распознавание может продолжаться.');
              return;
            }
            if (effect.type === 'telegram.zone') this.controller.telegramZone = effect.previousZone;
            throw new Error('Ожидание расшифровки. Дождитесь появления текста.');
          }
          this.telegramAwaitingTranscription = null;
        }
        if (effect.type === 'telegram.zone') {
          if (this.dictation) { this.controller.telegramZone = effect.previousZone; throw new Error('Сначала завершите диктовку.'); }
          this.indicator.notice?.(effect.zone === 'chats' ? 'Чаты' : 'Переписка');
          return;
        }
        if (effect.type === 'telegram.dictation') {
          if (this.dictation) {
            if (this.dictation.pid !== context.pid || !this.dictation.telegram) throw new Error('Завершите начатую диктовку.');
            const verified = await this.telegramRequest({ op: 'telegramDraftState', pid: context.pid });
            if (!verified?.ok || !/^[0-9a-f]{64}$/.test(verified.digest ?? '')) throw new Error('Вернитесь в поле ввода Telegram и завершите диктовку вручную.');
            const digest = verified.digest;
            await this.toggleDictation(context);
            this.telegramAwaitingTranscription = { pid: context.pid, digest };
            return;
          }
          const result = await this.telegramRequest({ op: 'telegramFocusComposer', pid: context.pid });
          if (!result?.ok) throw new Error('Не удалось найти поле ввода Telegram.');
          if (!/^[0-9a-f]{64}$/.test(result.digest ?? '')) throw new Error('Не удалось проверить поле ввода Telegram.');
          await this.toggleDictation(context);
          this.dictation.telegram = true;
          return;
        }
        if (effect.type === 'telegram.finishDictation') {
          if (!this.dictation) return executeSystemAction({ ...effect, type: 'telegram.submit' }, payload => this.telegramRequest(payload));
          if (this.dictation.pid !== context.pid || !this.dictation.telegram) throw new Error('Завершите начатую диктовку.');
          const result = await this.telegramRequest({ op: 'telegramDraftState', pid: context.pid });
          if (!result?.ok || !/^[0-9a-f]{64}$/.test(result.digest ?? '')) throw new Error('Вернитесь в поле ввода Telegram и завершите диктовку вручную.');
          const digest = result.digest;
          await this.toggleDictation(context);
          this.telegramAwaitingTranscription = { pid: context.pid, digest };
          return;
        }
        if (effect.type === 'telegram.cancelOrClear') {
          if (!this.dictation) return executeSystemAction({ ...effect, type: 'telegram.clear' }, payload => this.telegramRequest(payload));
          if (this.dictation.pid !== context.pid || !this.dictation.telegram) throw new Error('Завершите начатую диктовку.');
          const verified = await this.telegramRequest({ op: 'telegramVerifyComposer', pid: context.pid });
          if (!verified?.ok) throw new Error('Вернитесь в поле ввода Telegram и отмените диктовку вручную.');
          await this.telegramEscape(context);
          this.dictation = null;
          return;
        }
        if (this.dictation) throw new Error('Сначала завершите диктовку.');
        return executeSystemAction(effect, payload => this.telegramRequest(payload));
      }
      const codexRequest = payload => {
        if (controlGeneration !== this.controlGeneration) throw CODEX_EFFECT_DISCARDED;
        return this.system.request(payload);
      };
      if (effect.type === 'dictation.toggle') {
        if (effect.context?.app === 'codex') await this.toggleCodexDictation(effect.context, effect.codexDictationIntent, effect.codexDictationGestureGeneration);
        else await this.toggleDictation(effect.context);
        return;
      }
      if (effect.type === 'dictation.cancel' && effect.context?.app === 'codex' && !this.dictation && this.codexPendingRelease) {
        // Do not interpret a recovery press as "clear draft" while a sent
        // recording still has a token awaiting release.
        const pending = this.codexPendingRelease;
        await this.releaseCodexDictation({ pid: pending.pid }, pending.token);
        if (this.codexPendingRelease === pending) this.codexPendingRelease = null;
        return;
      }
      if (effect.type === 'dictation.cancel' && this.displayedChatRow && this.currentContext?.pid === effect.context?.pid) {
        this.updateIndicator();
        return;
      }
      const recordingHere = this.dictation?.pid === effect.context?.pid && this.dictation !== null;
      if (effect.type === 'dictation.cancel' && effect.context?.app === 'codex') {
        if (this.dictation && !recordingHere) throw new Error('Вернитесь к приложению, где начали запись.');
        // A recording started here can only be cancelled, never cleared, even
        // if the app's accessibility tree cannot classify its current state.
        if (recordingHere) {
          if (this.dictation.codex) {
            await this.finishCodexDictation(effect.context, 'codexDictationCancel', effect.codexDictationIntent, effect.codexDictationGestureGeneration);
            return;
          }
          await executeCodexAction({ type: 'codex.cancelDictation', context: effect.context }, async payload => {
            const result = await codexRequest(payload);
            for (const [key, values] of Object.entries(CANCEL_DIAGNOSTIC_VALUES)) {
              if (values.includes(result?.diagnostic?.[key])) this.diagnostic('cancel-detail', { kind: `${key}:${result.diagnostic[key]}` });
            }
            if (CODEX_DIAGNOSTIC_REASONS.has(result?.reason)) {
              this.diagnostic('dictation-cancel', { kind: result.reason });
            }
            return result;
          }, { shortcut: this.composerShortcut });
          this.dictation = null;
          return;
        }
        const request = async payload => {
          const result = await codexRequest(payload);
          if (CODEX_DIAGNOSTIC_REASONS.has(result?.reason)) this.diagnostic('composer-action', { kind: result.reason });
          return result;
        };
        let binding;
        try {
          binding = await this.composerShortcut('composer.clear');
        } catch (error) {
          // An unavailable shortcut must not prevent cancellation of a
          // recording started outside the remote. Do not attempt a clear.
          const status = await codexRequest({ op: 'codexComposerState', pid: effect.context.pid });
          if (CODEX_DIAGNOSTIC_REASONS.has(status?.reason)) this.diagnostic('composer-state', { kind: status.reason });
          if (!status?.ok || status.state !== 'recording') throw error;
          await executeCodexAction({ type: 'codex.cancelDictation', context: effect.context }, request);
          this.dictation = null;
          return;
        }
        // The native helper classifies and clears in one operation. It reports
        // recording without clearing, so cancellation remains a distinct action.
        const result = await executeCodexAction({ type: 'codex.clear', context: effect.context }, request, { shortcut: async () => binding });
        if (result.state === 'recording') {
          await executeCodexAction({ type: 'codex.cancelDictation', context: effect.context }, request);
        }
        this.dictation = null;
        return;
      }
      if (effect.type === 'dictation.cancel' || (recordingHere && ['key.cancel', 'media.pause'].includes(effect.type))) {
        await this.cancelDictation(effect.context);
        return;
      }
      if (recordingHere && ['key.confirm', 'browser.nextTab', 'media.play'].includes(effect.type)) {
        throw new Error('Сначала остановите диктовку кнопкой 1.');
      }
      if (effect.type === 'codex.rotate' || effect.type === 'codex.openSelectedChat') {
        if (this.currentContext?.pid !== effect.context?.pid) return;
        if (effect.type === 'codex.rotate' && !this.displayedChatRow) {
          const result = await executeSystemAction({ ...effect, type: 'scroll' }, payload => this.system.request(payload));
          if (result.via) this.diagnostic('scroll', { kind: result.via });
          return;
        }
        if (!this.picker) throw new Error('Выбор чата недоступен.');
        if (effect.type === 'codex.rotate') {
          const previousRow = this.displayedChatRow;
          const state = await this.picker.move(effect.steps * (effect.direction === 'left' ? -1 : 1));
          this.showChatList(state, effect.context, { tick: Boolean(previousRow && state.selected?.id && state.selected.id !== previousRow) });
          return;
        }
        let recoveryGeneration = null;
        if (recordingHere) {
          const active = this.dictation;
          if (!active?.codex || !active.windowToken) throw new Error('Сначала завершите или отмените диктовку.');
          // The user may have stopped or sent a recording in Codex itself.
          // Only a read-only confirmation for the retained native target can
          // retire it; an unknown or missing target must stay blocked.
          const generation = this.controlGeneration;
          const gesture = this.codexDictationGestureGeneration;
          const state = await this.requestCodexDictation({ op: 'codexDictationState', pid: effect.context.pid, windowToken: active.windowToken });
          if (this.dictation !== active || this.controlGeneration !== generation || this.codexDictationGestureGeneration !== gesture ||
              this.currentContext?.pid !== effect.context.pid) return;
          if (!state?.ok || state.phase !== 'idle' || state.targetMissing === true) throw new Error('Сначала завершите или отмените диктовку.');
          await this.retireIdleCodexDictation(effect.context, active);
          if (this.controlGeneration !== generation || this.codexDictationGestureGeneration !== gesture || this.currentContext?.pid !== effect.context.pid) return;
          recoveryGeneration = { generation, gesture };
        }
        if (!this.displayedChatRow) {
          const state = await this.picker.show();
          if (recoveryGeneration && (this.controlGeneration !== recoveryGeneration.generation ||
              this.codexDictationGestureGeneration !== recoveryGeneration.gesture || this.currentContext?.pid !== effect.context.pid)) return;
          this.showChatList(state, effect.context);
          return;
        }
        const result = await this.picker.open(effect.context, this.displayedChatRow);
        if (result?.kind === 'show-more' || result?.kind === 'project') this.showChatList(result.state, effect.context);
        else {
          this.displayedChatRow = null;
          this.indicator.set('hide');
        }
        return;
      }
      if (effect.type === 'voice.start' && this.dictation) throw new Error('Сначала завершите или отмените диктовку.');
      if (effect.type === 'codex.steer' && recordingHere && this.dictation?.codex) {
        await this.steerCodexDictation(effect);
        return;
      }
      if (effect.type === 'codex.submit' && recordingHere && this.dictation?.codex) {
        await this.finishCodexDictation(effect.context, 'codexDictationSend', effect.codexDictationIntent, effect.codexDictationGestureGeneration);
        return;
      }
      if (isCodexDelivery && this.dictation && !recordingHere) throw new Error('Завершите диктовку в приложении, где начали запись.');
      const execute = effect.type.startsWith('codex.') ? executeCodexAction : executeSystemAction;
      const action = effect.type === 'codex.submit' && recordingHere ? { ...effect, recording: true }
        : effect.type === 'codex.submit' ? { ...effect, type: 'codex.submitOrSteer' } : effect;
      if (effect.type.startsWith('codex.')) await execute(action, async payload => {
        const result = await codexRequest(payload);
        if (payload.op === 'codexSteer') this.diagnostic('codex-steer', { kind: result?.ok ? 'shortcut-sent' : 'rejected' });
        if (payload.op === 'codexSubmitOrSteer' && ['submit', 'submit-stop', 'submit-state', 'submit-focus', 'submit-value', 'queued-steer'].includes(result?.via)) {
          this.diagnostic('composer-submit', { kind: result.via });
        }
        if (payload.op === 'codexSubmitOrSteer' && CODEX_DIAGNOSTIC_REASONS.has(result?.reason)) {
          this.diagnostic('composer-state', { kind: result.reason });
        }
        if (payload.op === 'codexSubmitOrSteer') {
          for (const [key, values] of Object.entries(SUBMIT_DIAGNOSTIC_VALUES)) {
            if (values.includes(result?.diagnostic?.[key])) this.diagnostic('composer-detail', { kind: `${key}:${result.diagnostic[key]}` });
          }
        }
        return result;
      }, { shortcut: this.composerShortcut, queuedSteerShortcut: this.queuedSteerShortcut });
      else await execute(action, async payload => {
        const requestStarted = effect.type === 'switcher.open' ? this.now() : null;
        const result = await this.system.request(payload);
        if (effect.type === 'switcher.open' && result?.ok) this.startSwitcherTimer(effect.switcherGeneration, requestStarted);
        if (effect.type.startsWith('switcher.') && result?.error === 'switcher-closed') effect.switcherClosed = true;
        if (effect.type === 'chrome.pageMove' && ['succeeded', 'failed'].includes(result?.pageFocusRecovery)) {
          this.diagnostic('browser-focus-recovery', { kind: result.pageFocusRecovery });
        }
        if (result?.ok && ['chrome.pageMove', 'chrome.pageActivate', 'browser.adjust'].includes(effect.type)) this.browserPageFocusWarningShown = false;
        if (effect.type === 'browser.adjust' && !result?.ok && result?.error === 'chrome-control-not-adjustable') effect.browserAdjustUnsupported = true;
        // Page navigation verifies the focused element in the native helper
        // immediately before every key. A temporary loss of that focus must
        // not silently change the dial into a tab switcher.
        if (!result?.ok && (
          (['chrome.pageMove', 'chrome.pageActivate'].includes(effect.type) && result?.error === 'chrome-page-focus-unavailable') ||
          (effect.type === 'browser.adjust' && result?.error === 'chrome-focus-unavailable')
        )) effect.browserPageFocusLost = true;
        return result;
      });
      if (effect.type === 'codex.submit' && recordingHere) {
        this.dictation = null;
      }
    }).catch(error => {
      if (error === CODEX_EFFECT_DISCARDED) return;
      // A queued send/clear from a failed start must not run as an idle
      // composer action. Keep a captured/uncertain recorder recoverable.
      if (effect.type === 'dictation.toggle' && effect.codexDictationIntent &&
          (!this.dictation?.codex || this.dictation.pid !== effect.context?.pid || this.dictation.intent !== effect.codexDictationIntent)) {
        effect.codexDictationIntent.completedBy = 'cancel';
        if (this.codexDictationIntent === effect.codexDictationIntent) {
          this.codexDictationIntent = this.dictation?.codex ? this.dictation.intent : null;
          if (this.codexDictationIntent) this.codexDictationIntent.plannedFinished = false;
        }
      }
      if (effect.mattermostZoneGeneration !== undefined && effect.mattermostZoneGeneration !== this.mattermostZoneGeneration) return;
      // A user may have changed browser mode while an AX request was in
      // flight. Its old failure must not interrupt the current mode.
      if (effect.browserFocusGeneration !== undefined && effect.browserFocusGeneration !== this.browserFocusGeneration) return;
      if (effect.browserModeGeneration !== undefined && effect.browserModeGeneration !== this.browserFocusGeneration) return;
      if (effect.browserPageFocusLost && effect.browserFocusGeneration === this.browserFocusGeneration) {
        // Drop already buffered turns from the old focus, but keep the page
        // mode. Fresh turns are checked again by the native helper and work
        // as soon as the user puts focus back into the page.
        this.browserFocusGeneration += 1;
        this.browserFocusReady = true;
      } else if (!effect.browserAdjustUnsupported && effect.browserFocusGeneration !== undefined && effect.browserFocusGeneration === this.browserFocusGeneration) {
        this.browserFocusGeneration += 1;
        this.browserFocusReady = false;
        this.controller.chromeZone = 'tabs';
        this.controller.chromeAdjust = false;
        this.updateIndicator();
      }
      if (isCodexDelivery) this.submitFailureGeneration += 1;
      this.diagnostic('error', { stage: effect.type, error: error.message });
      if (effect.type === 'switcher.open' || effect.switcherClosed) {
        // Only skip buffered actions when the helper confirms it is closed.
        // An open timeout may still leave a native switcher that needs cancel.
        if (effect.switcherClosed) this.failedSwitcherGeneration = effect.switcherGeneration;
        // A delayed failure from an earlier switcher must not close a new one.
        if (effect.switcherGeneration !== this.switcherGeneration) return;
        this.clearSwitcherTimer();
        if (this.controller.mode === 'switcher') {
          for (const timing of this.pendingTimings) timing.cancelled = true;
          this.controller.expireSwitcher();
          this.updateIndicator();
        }
      }
      if (effect.browserPageFocusLost) {
        if (this.browserPageFocusWarningShown) return;
        this.browserPageFocusWarningShown = true;
      }
      this.indicator.notice?.(error.message);
      this.notify(error.message);
    });
  }

  clearSwitcherTimer() {
    if (this.switcherTimer !== null) this.timers.clearTimeout(this.switcherTimer);
    this.switcherTimer = null;
  }

  startSwitcherTimer(generation, requestStarted) {
    if (generation !== this.switcherGeneration || this.controller.mode !== 'switcher') return;
    this.clearSwitcherTimer();
    // The native helper starts its own 30-second timeout while handling open.
    // Counting from request dispatch avoids keeping our mode active longer if
    // the helper's response arrives late.
    const delay = Math.max(0, 30000 - Math.max(0, this.now() - requestStarted));
    this.switcherTimer = this.timers.setTimeout(() => {
      if (generation !== this.switcherGeneration || this.controller.mode !== 'switcher') return;
      this.switcherTimer = null;
      // A focus request may still be resolving for a press that began while
      // the switcher was open. Consume it even if controller.down runs later.
      for (const timing of this.pendingTimings) timing.cancelled = true;
      this.controller.expireSwitcher();
      this.updateIndicator();
    }, delay);
    this.switcherTimer?.unref?.();
  }

  updateIndicator() {
    this.displayedChatRow = null;
    if (this.currentContext?.browserProfile && ['chrome', 'safari'].includes(this.currentContext.app) && this.controller.mode !== 'switcher') {
      this.indicator.set(`chrome-${this.controller.chromeAdjust ? 'adjust' : this.controller.chromeZone}`);
    } else this.indicator.set(this.controller.mode === 'navigation' ? 'navigation' : 'hide');
  }

  showChatList(state, context, { tick = false } = {}) {
    if (!state.selected) throw new Error('Локальные проекты и чаты Codex не найдены.');
    if (this.currentContext?.pid !== context?.pid) return;
    this.displayedChatRow = state.selected.id;
    this.indicator.chat?.(state, { tick });
  }

  async mattermostSystemRequest(payload) {
    const permitted = MATTERMOST_DIAGNOSTIC_OPERATIONS.has(payload?.op);
    let result;
    try {
      result = await this.system.request(payload);
    } catch (error) {
      if (permitted) this.diagnostic('mattermost-detail', { kind: `${payload.op}:request-failed` });
      throw error;
    }
    if (permitted && !result?.ok) {
      const code = MATTERMOST_DIAGNOSTIC_ERRORS.has(result?.error) ? result.error : 'unknown';
      this.diagnostic('mattermost-detail', { kind: `${payload.op}:${code}` });
    }
    return result;
  }

  async telegramRequest(payload) {
    const result = await this.system.request(payload);
    if (payload?.op === 'telegramScroll' && result?.ok === true && ['telegram-scrollbar', 'telegram-scrollbar-edge'].includes(result.via)) {
      this.diagnostic('telegram-scroll', { kind: result.via });
    }
    if (TELEGRAM_DIAGNOSTIC_OPERATIONS.has(payload?.op) && result?.ok === false) {
      for (const reason of new Set([result.reason, result.snapshotReason])) {
        if (TELEGRAM_DIAGNOSTIC_REASONS.has(reason)) this.diagnostic('telegram-detail', { kind: reason });
      }
    }
    return result;
  }

  async telegramEscape(context) {
    // The helper checks the captured process immediately before sending the
    // key. A failed or expired target must leave our voice state unchanged.
    const result = await this.system.request({ op: 'hotkeySequence', pid: context.pid, codes: [53], presses: 1 });
    if (!result?.ok) throw new Error('Не удалось передать Escape в Telegram. Проверьте активное окно.');
  }

  async toggleCodexDictation(context, intent, gestureGeneration = this.codexDictationGestureGeneration) {
    if (!Number.isInteger(context?.pid) || context.pid <= 0) throw new Error('Codex больше не является активным приложением.');
    const generation = this.controlGeneration;
    const previous = this.dictation;
    if (previous && previous.pid !== context.pid) {
      if (!previous.codex || !previous.windowToken) throw new Error('Завершите диктовку в приложении, где начали запись.');
      const released = await this.requestCodexDictation({ op: 'codexDictationRelease', pid: previous.pid, windowToken: previous.windowToken, onlyIfExited: true });
      if (!released?.ok) throw new Error('Вернитесь в окно Codex, где начали диктовку.');
      this.dictation = null;
      if (previous.intent) {
        previous.intent.completedBy = 'cancel';
        if (intent === previous.intent) {
          intent = { plannedStarted: true, plannedFinished: false };
          if (this.codexDictationIntent === previous.intent) this.codexDictationIntent = intent;
        }
      }
    }
    // Sending may have changed the frontmost window before the old recording
    // could be inspected. Retire its token without touching either composer.
    // Release is idempotent and never presses a button, so retrying it is safe.
    if (this.codexPendingRelease) {
      const pending = this.codexPendingRelease;
      try {
        await this.releaseCodexDictation({ pid: pending.pid }, pending.token);
        if (this.codexPendingRelease === pending) this.codexPendingRelease = null;
      } catch {
        throw new Error('Диктовка ещё завершается. Попробуйте снова.');
      }
    }
    if (this.controlGeneration !== generation) return;
    const active = this.dictation;
    if (active && (!active.codex || !active.windowToken)) throw new Error('Проверьте состояние диктовки Codex вручную.');
    const token = active?.windowToken || this.codexDictationToken();
    if (typeof token !== 'string' || !/^[0-9a-f-]{36}$/i.test(token)) throw new Error('Не удалось создать защиту окна Codex.');
    // This token identifies an in-flight native command, not a microphone
    // toggle. Until the helper responds, it cannot authorize sending text.
    this.dictation = { pid: context.pid, codex: true, windowToken: token, uncertain: true, uncertainAction: active ? 'reconcile' : 'start', intent: active?.intent ?? intent };
    const result = await this.requestCodexDictation({ op: 'codexDictationToggle', pid: context.pid, windowToken: token });
    if (!result?.ok) {
      // Report only known native reason codes, never arbitrary helper output,
      // AX labels, token values, or text from the active window.
      const reason = CODEX_DICTATION_SEND_REASONS.has(result?.reason) ? result.reason
        : result?.error === 'codex-dictation-request-expired' ? 'expired' : 'unclassified';
      this.diagnostic('codex-dictation-detail', { kind: `toggle:${reason}` });
      if (reason === 'dictation_phase_unavailable') {
        if (['idle', 'recording', 'starting', 'transcribing', 'unknown'].includes(result?.observedPhase)) {
          this.diagnostic('codex-dictation-detail', { kind: `toggle-phase:${result.observedPhase}` });
        }
        if (CODEX_DICTATION_PHASE_DETAILS.has(result?.phaseDetail)) {
          this.diagnostic('codex-dictation-detail', { kind: `toggle-detail:${result.phaseDetail}` });
        }
      }
      if (reason === 'dictation_recorder_unavailable' && CODEX_RECORDER_DETAILS.has(result?.recorderDetail)) {
        this.diagnostic('codex-dictation-detail', { kind: `recorder:${result.recorderDetail}` });
      }
      if (result?.outcome === 'not_sent') {
        this.dictation = active || null;
        if (!active) {
          if (intent) intent.completedBy = 'cancel';
          if (this.codexDictationIntent === intent) this.codexDictationIntent = null;
        } else if (this.codexDictationIntent === intent) intent.plannedFinished = false;
      }
      throw new Error(result?.error || 'Не удалось передать сочетание диктовки Codex.');
    }
    if (result.windowToken !== token || !['start', 'stop'].includes(result.action)) {
      throw new Error('Не удалось подтвердить действие диктовки Codex.');
    }
    const starting = result.action === 'start';
    if (active?.intent && (starting || active.intent !== intent)) {
      // Live idle can supersede a recording ended with the mouse. An earlier
      // queued 2 or 3 must not act on the replacement recording.
      const previous = active.intent;
      previous.completedBy = 'cancel';
      if (previous === intent) {
        intent = { plannedStarted: true, plannedFinished: false };
        if (this.codexDictationIntent === previous) this.codexDictationIntent = intent;
      }
    }
    this.dictation = { pid: context.pid, codex: true, windowToken: token, uncertain: true, uncertainAction: result.action, intent };
    this.diagnostic('codex-dictation-detail', { kind: `toggle:${result.action}` });
    const completed = await this.waitForCodexDictation(context, token, starting ? 'recording' : 'idle', intent,
      starting ? { gestureGeneration } : undefined);
    if (completed && !starting && intent) {
      intent.completedBy = 'stop';
      if (this.codexDictationIntent === intent) this.codexDictationIntent = null;
    }
  }

  async recordingForDelivery(context, intent, gestureGeneration) {
    const active = this.dictation;
    if (!active?.codex || active.pid !== context.pid || active.intent !== intent || !active.windowToken) {
      throw new Error('Проверьте состояние диктовки Codex вручную.');
    }
    if (active.uncertainAction === 'start') {
      // Startup observation can fail after the recorder started. Only re-read
      // the retained token; never replay the toggle or a previous delivery.
      const confirmed = await this.waitForCodexDictation(context, active.windowToken, 'recording', intent,
        { gestureGeneration, eager: true });
      if (!confirmed && this.dictation === active && this.codexDictationIntent === intent && !intent?.completedBy) intent.plannedFinished = false;
      return confirmed ? this.dictation : null;
    }
    if (active.uncertainAction === 'stop' || active.uncertainAction === 'steer-stop') {
      // Transcription may finish after our wait timed out. Retire that token
      // without implicitly sending a draft edited in the meantime.
      const state = await this.requestCodexDictation({ op: 'codexDictationState', pid: context.pid, windowToken: active.windowToken });
      if (state?.ok && state.phase === 'idle') {
        await this.retireIdleCodexDictation(context, active);
        throw new Error('Запись завершена. Проверьте текст и повторите отправку или корректировку.');
      }
    }
    if (active.uncertain) throw new Error('Проверьте состояние диктовки Codex перед отправкой.');
    return active;
  }

  async steerCodexDictation(effect) {
    const { context, codexDictationIntent: intent, codexDictationGestureGeneration: gesture } = effect;
    const generation = this.controlGeneration;
    const active = await this.recordingForDelivery(context, intent, gesture);
    if (!active) return;
    const current = () => this.dictation === active && this.controlGeneration === generation &&
      this.codexDictationGestureGeneration === gesture && this.currentContext?.app === 'codex' &&
      this.currentContext.pid === context.pid;
    // Resolve the binding before stopping the recorder; a missing shortcut
    // should leave the user's recording available for normal Send or Cancel.
    const binding = await this.composerShortcut('composer.steer');
    if (!current()) return;
    const target = { pid: context.pid, windowToken: active.windowToken };
    active.uncertain = true;
    active.uncertainAction = 'steer-stop';
    const stopped = await this.requestCodexDictation({ op: 'codexDictationStopForSteer', ...target });
    if (!stopped?.ok) {
      if (stopped?.outcome === 'not_sent') {
        if (stopped.reason === 'dictation_idle') {
          await this.retireIdleCodexDictation(context, active);
        } else {
          active.uncertain = false;
          delete active.uncertainAction;
          if (this.codexDictationIntent === intent) intent.plannedFinished = false;
        }
      }
      throw new Error(recordingDeliveryError(stopped, 'Не удалось остановить запись для корректировки. Проверьте окно Codex.'));
    }
    // Retire this terminal gesture even on timeout, interruption or a lost
    // reply. A buffered tap must never send the draft a second time.
    if (intent) intent.completedBy = 'steer';
    try {
      const deadline = Date.now() + CODEX_TRANSCRIPTION_TIMEOUT_MS;
      const interval = 200;
      for (let elapsed = 0; current() && Date.now() < deadline && elapsed < CODEX_TRANSCRIPTION_TIMEOUT_MS; elapsed += interval) {
        const result = await this.requestCodexDictation({ op: 'codexDictationSteer', ...target, ...binding });
        if (result?.ok) return;
        // A transient AX read can fail before native even sees the phase.
        // Only retry definite non-delivery; native revalidates the token,
        // turn and transcript before it can post a single shortcut.
        if (result?.outcome !== 'not_sent' || (result.reason !== 'dictation_transcript_pending' &&
            !['dictation_snapshot_unavailable', 'dictation_accessibility_unavailable'].includes(result.reason))) {
          throw new Error(result?.error || 'Не удалось подтвердить корректировку. Проверьте чат и черновик.');
        }
        await this.codexDictationWait(interval);
      }
      if (current()) throw new Error('Распознавание затянулось. Проверьте текст и нажмите 1+2 для корректировки.');
    } finally {
      await this.detachCodexDictation(active);
    }
  }

  async finishCodexDictation(context, op, intent, gestureGeneration) {
    const generation = this.controlGeneration;
    let active = this.dictation;
    if (!active?.codex || active.pid !== context?.pid || active.intent !== intent || !active.windowToken || !['codexDictationSend', 'codexDictationCancel'].includes(op)) {
      throw new Error('Проверьте состояние диктовки Codex вручную.');
    }
    if (op === 'codexDictationSend') {
      active = await this.recordingForDelivery(context, intent, gestureGeneration);
      if (!active || this.controlGeneration !== generation) return;
    }
    if (op === 'codexDictationCancel' && active.uncertainAction === 'cancel') {
      // A previous press may already have cancelled its recording. A later
      // 3 checks the outcome without cancelling a possible replacement.
      const state = await this.requestCodexDictation({ op: 'codexDictationState', pid: context.pid, windowToken: active.windowToken });
      if (!state?.ok || state.phase !== 'idle') throw new Error('Не удалось подтвердить предыдущую отмену. Проверьте запись в Codex.');
      await this.retireIdleCodexDictation(context, active);
      return;
    }
    const wasUncertain = active.uncertain === true, previousUncertainAction = active.uncertainAction;
    active.uncertain = true;
    active.uncertainAction = op === 'codexDictationSend' ? 'send' : 'cancel';
    const request = { op, pid: context.pid, windowToken: active.windowToken };
    let result = await this.requestCodexDictation(request);
    const recordSendResult = value => {
      if (op !== 'codexDictationSend') return;
      const reason = CODEX_DICTATION_SEND_REASONS.has(value?.reason) ? value.reason
        : value?.ok === true ? 'accepted'
        : value?.outcome === 'unknown' ? 'unknown'
        : value?.error === 'codex-dictation-request-expired' ? 'expired' : 'unclassified';
      this.diagnostic('codex-dictation-detail', { kind: `send:${reason}` });
      if (value?.ok === false && CODEX_RECORDER_DETAILS.has(value.recorderDetail)) {
        this.diagnostic('codex-dictation-detail', { kind: `recorder:${value.recorderDetail}` });
      }
    };
    recordSendResult(result);
    // Native Send independently validates the original window, recorder and
    // recording phase. A bounded retry is safe only when native explicitly
    // says no press was attempted, and the gesture still belongs to the same
    // active session. A timeout/unknown result is never retried.
    const mayRetry = () => this.controlGeneration === generation && this.dictation === active &&
      active.intent === intent && this.codexDictationIntent === intent && !intent?.completedBy &&
      this.codexDictationGestureGeneration === gestureGeneration &&
      this.currentContext?.app === 'codex' && this.currentContext?.pid === context.pid &&
      this.currentContext?.bundleId === context.bundleId;
    if (op === 'codexDictationCancel' && result?.outcome === 'not_sent' && result.reason === 'dictation_phase_unavailable' &&
        result.observedPhase === 'starting' && mayRetry()) {
      // A fast 3 often arrives while Codex is opening the microphone. The
      // first cancel definitely did nothing. Wait only for this recorder.
      active.uncertain = wasUncertain;
      active.uncertainAction = previousUncertainAction;
      if (!await this.waitForCodexDictation(context, active.windowToken, 'recording', intent, { gestureGeneration, eager: true })) return;
      active = this.dictation;
      if (!mayRetry()) return;
      active.uncertain = true;
      active.uncertainAction = 'cancel';
      result = await this.requestCodexDictation(request);
    }
    if (op === 'codexDictationSend' && result?.ok === false && result.outcome === 'not_sent' &&
        result.reason !== 'dictation_idle' && result.error !== 'codex-dictation-request-expired' && mayRetry()) {
      await this.codexDictationWait(120);
      if (mayRetry()) {
        result = await this.requestCodexDictation(request);
        recordSendResult(result);
      }
    }
    if (result?.ok === false && result.outcome === 'not_sent' && result.reason === 'dictation_idle') {
      await this.retireIdleCodexDictation(context, active);
      if (op === 'codexDictationSend') throw new Error('Запись уже остановлена. Проверьте чат и нажмите отправку ещё раз.');
      return;
    }
    if (!result?.ok) {
      if (result?.outcome === 'not_sent') {
        active.uncertain = wasUncertain;
        active.uncertainAction = previousUncertainAction;
        if (this.codexDictationIntent === intent) intent.plannedFinished = false;
      }
      if (op === 'codexDictationSend') throw new Error(recordingDeliveryError(result, 'Не удалось завершить диктовку Codex.'));
      throw new Error(result?.error || 'Не удалось завершить диктовку Codex.');
    }
    if (intent) intent.completedBy = op === 'codexDictationSend' ? 'send' : 'cancel';
    if (op === 'codexDictationSend') {
      // AXPress was accepted. The composer may disappear or the window may
      // change immediately after sending, so do not wait for its idle state.
      // Suppress already queued terminal actions with completedBy and release
      // the old token without ever sending the message a second time.
      await this.detachCodexDictation(active);
      return;
    }
    await this.waitForCodexDictation(context, active.windowToken, 'idle', intent);
    if (this.codexDictationIntent === intent) this.codexDictationIntent = null;
  }

  async waitForCodexDictation(context, token, expected, intent, interruptOnGesture) {
    const startedAt = Date.now();
    let deadline = startedAt + this.codexDictationTimeoutMs;
    let maxAttempts = Math.ceil(this.codexDictationTimeoutMs / 100);
    const generation = this.controlGeneration;
    const sameSession = () => this.controlGeneration === generation && this.dictation?.codex &&
      this.dictation.pid === context.pid && this.dictation.windowToken === token && this.dictation.intent === intent;
    let interruptEnabled = false;
    const interrupted = () => !sameSession() || (interruptEnabled && interruptOnGesture &&
      this.codexDictationGestureGeneration !== interruptOnGesture.gestureGeneration);
    let interrupt, signal;
    if (interruptOnGesture) {
      signal = new Promise(resolve => { interrupt = () => resolve(CODEX_DICTATION_WAIT_INTERRUPTED); });
    }
    const enableInterruption = () => {
      if (interruptOnGesture && !interruptEnabled) {
        interruptEnabled = true;
        this.codexDictationPhaseWaiters.add(interrupt);
      }
    };
    if (interruptOnGesture?.eager) enableInterruption();
    let transientFailures = 0;
    try {
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      if (interrupted()) return false;
      const delay = this.codexDictationWait(100);
      if (interruptEnabled && await Promise.race([delay, signal]) === CODEX_DICTATION_WAIT_INTERRUPTED) return false;
      if (!interruptEnabled) await delay;
      if (interrupted()) return false;
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      let timeout;
      const state = await Promise.race([
        this.requestCodexDictation({ op: 'codexDictationState', pid: context.pid, windowToken: token }),
        new Promise((_, reject) => { timeout = setTimeout(() => reject(new Error('Не удалось подтвердить состояние диктовки Codex.')), remaining); }),
        ...(interruptEnabled ? [signal] : []),
      ]).finally(() => clearTimeout(timeout));
      if (state === CODEX_DICTATION_WAIT_INTERRUPTED || interrupted()) return false;
      if (!state?.ok) {
        if (CODEX_DICTATION_TRANSIENT_STATE_REASONS.has(state?.reason)) {
          this.diagnostic('codex-dictation-detail', { kind: `state:${state.reason}` });
          if (++transientFailures < 3) { enableInterruption(); continue; }
        }
        throw new Error('Не удалось подтвердить состояние диктовки Codex.');
      }
      transientFailures = 0;
      if (expected === 'idle' && state.phase === 'transcribing') {
        // Recognition of a long recording can legitimately outlast startup.
        deadline = startedAt + CODEX_TRANSCRIPTION_TIMEOUT_MS;
        maxAttempts = Math.ceil(CODEX_TRANSCRIPTION_TIMEOUT_MS / 100);
      }
      if (state.phase === 'idle' && state.targetMissing === true && expected === 'recording') {
        await this.releaseCodexDictation(context, token);
        this.dictation = null;
        if (intent) intent.completedBy = 'cancel';
        if (this.codexDictationIntent === intent) this.codexDictationIntent = null;
        throw new Error('Запись не началась. Нажмите 1 ещё раз.');
      }
      if (state.phase === expected) {
        if (expected === 'recording') this.dictation = { pid: context.pid, codex: true, windowToken: token, intent };
        else {
          await this.releaseCodexDictation(context, token);
          this.dictation = null;
        }
        return true;
      }
      if (expected === 'recording' && ['starting', 'unknown'].includes(state.phase)) enableInterruption();
    }
    throw new Error('Не удалось подтвердить состояние диктовки Codex. Проверьте запись вручную.');
    } finally {
      if (interrupt) this.codexDictationPhaseWaiters.delete(interrupt);
    }
  }

  async requestCodexDictation(payload) {
    const started = performance.now();
    const stage = CODEX_DICTATION_REQUEST_STAGES[payload.op];
    let result;
    try {
      result = await this.system.request(payload);
      return result;
    } finally {
      // Each row intentionally uses only fixed values. Do not log the
      // request, native error text, identifiers, transcripts or drafts.
      const phase = result?.observedPhase ?? result?.phase;
      const reason = result?.reason;
      const detail = result?.recorderDetail ?? result?.phaseDetail;
      this.diagnostic('codex-dictation-request', {
        stage, durationMs: Math.round(performance.now() - started),
        outcome: ['sent', 'not_sent', 'unknown'].includes(result?.outcome) ? result.outcome
          : result?.ok === true ? 'ok' : result ? 'failed' : 'transport_error',
        ...(CODEX_DICTATION_PHASES.has(phase) ? { phase } : {}),
        ...(CODEX_DICTATION_SEND_REASONS.has(reason) ? { reason }
          : result?.error === 'codex-dictation-request-expired' ? { reason: 'expired' } : {}),
        ...(CODEX_RECORDER_DETAILS.has(detail) || CODEX_DICTATION_PHASE_DETAILS.has(detail) ||
          ['buttons_replaced', 'buttons_verified'].includes(detail) ? { detail }
          : result?.targetMissing === true ? { detail: 'target_missing' } : {}),
      });
    }
  }

  async releaseCodexDictation(context, token) {
    const result = await this.requestCodexDictation({ op: 'codexDictationRelease', pid: context.pid, windowToken: token });
    if (!result?.ok) throw new Error('Не удалось завершить сеанс диктовки Codex. Повторите отмену.');
  }

  async detachCodexDictation(active) {
    this.dictation = null;
    if (this.codexDictationIntent === active.intent) this.codexDictationIntent = null;
    const pending = { pid: active.pid, token: active.windowToken };
    this.codexPendingRelease = pending;
    try {
      await this.releaseCodexDictation({ pid: pending.pid }, pending.token);
      if (this.codexPendingRelease === pending) this.codexPendingRelease = null;
    } catch {
      // The next start retries this idempotent release.
    }
  }

  async retireIdleCodexDictation(context, active) {
    await this.releaseCodexDictation(context, active.windowToken);
    if (this.dictation === active) this.dictation = null;
    if (active.intent) active.intent.completedBy = 'cancel';
    if (this.codexDictationIntent === active.intent) this.codexDictationIntent = null;
  }

  async toggleDictation(context) {
    if (this.dictation && this.dictation.pid !== context.pid) {
      throw new Error('Завершите диктовку в приложении, где начали запись.');
    }
    const active = this.dictation;
    const shortcut = active?.shortcut || await this.dictationShortcut();
    const result = await this.system.request({ op: 'hotkeySequence', pid: context.pid, codes: shortcut.codes, presses: active ? 1 : shortcut.startPresses });
    if (!result?.ok) throw new Error('Не удалось передать сочетание диктовки. Проверьте активное приложение и «Универсальный доступ».');
    this.dictation = active ? null : { pid: context.pid, shortcut };
  }

  async cancelDictation(context) {
    if (this.dictation && this.dictation.pid !== context.pid) throw new Error('Вернитесь к приложению, где начали запись.');
    if (context.app === 'codex') {
      await executeCodexAction({ type: 'codex.cancelDictation', context }, payload => this.system.request(payload));
    } else {
      await executeSystemAction({ type: 'key.cancel', context }, payload => this.system.request(payload));
    }
    this.dictation = null;
  }

  async context() {
    const result = await this.focus.request({ op: 'frontmost' });
    if (!result.ok || !Number.isInteger(result.pid) || result.pid <= 0) throw new Error('Не удалось определить активное приложение.');
    return { app: appKind(result.bundleId), pid: result.pid, bundleId: result.bundleId };
  }

  captureContext() {
    void this.context().then(context => this.diagnostic('capture-context', { app: context.app }),
      error => this.diagnostic('capture-error', { stage: 'focus', error: error.message }));
  }

  event(type, value) {
    const at = this.now();
    const button = typeof value === 'string' ? value : value?.button;
    let timing = null;
    // Invalidate a pending retry immediately on fresh physical input, before
    // asynchronous focus capture or button-up has resolved the next gesture.
    if (type === 'down' || type === 'dialDown' || type === 'rotate' || type === 'reset') {
      this.codexDictationGestureGeneration++;
      for (const interrupt of this.codexDictationPhaseWaiters) interrupt();
    }
    if (type === 'down') {
      timing = this.rawButtons.get(button) || { at, releasedAt: null };
      this.pendingTimings.add(timing);
      this.rawButtons.set(button, timing);
    } else if (type === 'up') {
      timing = this.rawButtons.get(button) || null;
      if (timing) timing.releasedAt = at;
      this.rawButtons.delete(button);
    } else if (type === 'dialDown') {
      timing = this.rawDial || { at, releasedAt: null };
      this.pendingTimings.add(timing);
      this.rawDial = timing;
    } else if (type === 'dialUp') {
      timing = this.rawDial;
      if (timing) timing.releasedAt = at;
      this.rawDial = null;
    } else if (type === 'reset') {
      this.controlGeneration += 1;
      // Queued gestures were discarded; future taps belong to the recording
      // actually retained by the helper, or start a fresh one.
      this.codexDictationIntent = this.dictation?.codex ? this.dictation.intent : null;
      if (this.codexDictationIntent) this.codexDictationIntent.plannedFinished = Boolean(this.codexDictationIntent.completedBy);
      this.mattermostZoneGeneration += 1;
      this.mattermostConfirmedZone = 'chats';
      this.clearSwitcherTimer();
      this.browserFocusGeneration += 1;
      this.browserFocusReady = false;
      this.browserPageFocusWarningShown = false;
      for (const record of this.pendingTimings) record.cancelled = true;
      this.pendingTimings.clear();
      this.rawButtons.clear(); this.rawDial = null;
    }
    const direction = type === 'rotate' ? (typeof value === 'string' ? value : value?.direction) : undefined;
    this.diagnostic('event', { type, button: button || undefined, direction });
    const snapshot = ['down', 'dialDown', 'rotate', 'profileActive'].includes(type)
      ? this.context().then(context => ({ context }), error => ({ error })) : null;
    this.events = this.events.then(async () => {
      if (type === 'reset') { this.controller.reset(); if (this.currentContext?.browserProfile || this.currentContext?.telegramProfile || this.currentContext?.mattermostProfile) this.currentContext = null; this.updateIndicator(); return; }
      if (type === 'up') { this.controller.up(value); if (timing) this.pendingTimings.delete(timing); return; }
      if (type === 'dialUp') { this.controller.dialUp(); if (timing) this.pendingTimings.delete(timing); return; }
      const result = await snapshot;
      if (type === 'profileActive' && (result.error || !['chrome', 'safari'].includes(result.context?.app))) return;
      if (result.error && this.controller.mode !== 'switcher') throw result.error;
      const context = result.context || this.currentContext;
      if (!context) throw new Error('Не удалось определить активное приложение.');
      const controlContext = value?.systemSwitcherOnly === true ? { ...context, systemSwitcherOnly: true }
        : value?.browserProfile === true ? { ...context, browserProfile: true }
        : value?.telegramProfile === true ? { ...context, telegramProfile: true }
        : value?.mattermostProfile === true || context.app === 'mattermost' ? { ...context, mattermostProfile: true } : context;
      if (this.currentContext?.mattermostProfile &&
          (!controlContext.mattermostProfile || controlContext.pid !== this.currentContext.pid || controlContext.app !== 'mattermost')) {
        this.mattermostZoneGeneration += 1;
        this.mattermostConfirmedZone = 'chats';
      }
      if (this.currentContext?.browserProfile && controlContext.browserProfile &&
          (this.currentContext.pid !== controlContext.pid || this.currentContext.app !== controlContext.app) &&
          this.controller.mode !== 'switcher') {
        this.browserFocusGeneration += 1;
        this.browserFocusReady = false;
        this.controller.reset();
      }
      const appChanged = this.currentContext?.pid !== controlContext.pid || !!this.currentContext?.browserProfile !== !!controlContext.browserProfile || !!this.currentContext?.telegramProfile !== !!controlContext.telegramProfile || !!this.currentContext?.mattermostProfile !== !!controlContext.mattermostProfile;
      this.currentContext = controlContext;
      this.diagnostic('context', { app: context.app });
      if (appChanged || type === 'profileActive') this.updateIndicator();
      if (controlContext.browserProfile && !['chrome', 'safari'].includes(controlContext.app) && this.controller.mode !== 'switcher') {
        this.controller.reset(); this.indicator.set('hide'); return;
      }
      if (controlContext.telegramProfile && controlContext.app !== 'telegram' && this.controller.mode !== 'switcher') {
        this.controller.reset(); this.indicator.set('hide'); return;
      }
      if (controlContext.mattermostProfile && (controlContext.app !== 'mattermost' || controlContext.bundleId !== 'Mattermost.Desktop') && this.controller.mode !== 'switcher') {
        this.controller.reset(); this.indicator.set('hide'); this.notify('Откройте Mattermost и повторите действие.'); return;
      }
      if (type === 'down') this.controller.down(button, { ...controlContext, original: typeof value === 'string' ? '' : value.original }, timing);
      else if (type === 'dialDown') this.controller.dialDown(controlContext, timing);
      else if (type === 'rotate') this.controller.rotate(direction, controlContext);
    }).catch(error => { this.diagnostic('error', { stage: 'event', error: error.message }); this.indicator.notice?.(error.message); this.notify(error.message); });
    return this.events;
  }

  async close() {
    this.clearSwitcherTimer();
    await this.events;
    this.controller.reset();
    for (;;) {
      const pending = this.effects;
      await pending;
      if (pending === this.effects) break;
    }
    this.indicator.close();
    this.picker?.close?.();
    this.system.close();
    if (this.focus !== this.system) this.focus.close();
  }
}
