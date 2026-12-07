<script setup lang="ts">
// 游戏页(浏览器驱动回合):本地游戏会话 + 本地作品(人物卡) → /api/ai/chat 中继
// 叙事流式(打字机)→ 选项结构化 → mergeState 本地应用 → 落 IndexedDB + 本地存档点
// 回滚完全本地(存盘点恢复);登录用户可一键同步云端(跨设备续玩)。
import { aiChat, aiChatJson, CancelledError, type RelayedUsage } from '../../utils/aiRelay'
import { estimateTextTokens } from '#shared/token-estimate'
import { isAdultModeEnabled, setAdultModeEnabled } from '../../utils/adultMode'
import { loadScenePrefs, saveScenePrefs } from '../../utils/scenePrefs'
import { loadNarrTemp, saveNarrTemp, NARR_TEMP_MIN, NARR_TEMP_MAX, NARR_TEMP_STEP } from '../../utils/narrPrefs'
import { loadEnabledAiSkillObjects, listInstalledSkills, loadEnabledAiSkills, saveEnabledAiSkills } from '../../utils/aiSkills'
import { ADULT_CONTENT_POLICY, buildTurnPromptWithParts, cardBrief, effectiveCards, ensureDesires, mergeState, narratorDeviceSpec, turnOptionsSchema, estimateTurnPromptBreakdown, REINJECT_WINDOW_CHARS, applyNodeProgress, nodeStallGuidance, stateForPrompt } from '#shared/game'
import { uuid } from '#shared/novel'
import type { CharacterDynamicState, GameState, LocalGame, TurnStructured } from '#shared/novel'
import type { BookView } from '#shared/book-view'
import { getLocalGame, saveLocalGameRow, listGameMessages, syncGameMessages, deleteGameMessagesAfter, gameToRow } from '../../utils/gameStore'
import { addWorkTokensSmart, touchWorkSmart, loadWorkView } from '../../utils/bookStoreV2'
import type { AiSkill } from '#shared/ai-skills'
import { saveGamePoint, listGamePoints, pruneGamePoints, capGamePoints, hasGamePoint } from '../../utils/gameSaveStore'
import { toyController } from '../../toy/api'
import { loadToySettings } from '../../toy/store'
import { loadAllPluginSpecs } from '../../toy/runtime/adapter-loader'
import { isAdapterEnabled, DEFAULT_TOY_SETTINGS } from '#shared/toy'
import type { ToySettings } from '#shared/toy'
import { describePlugin } from '#shared/plugin'
import { loadNarrSpeed, saveNarrSpeed, narrSpeedTierOf, clampNarrCps, NARR_SPEED_TIERS, NARR_SPEED_DEFAULT } from '../../utils/narrSpeed'
import { loadReinjectInterval, saveReinjectInterval, REINJECT_INTERVAL_MIN, REINJECT_INTERVAL_MAX } from '../../utils/reinjectPrefs'
import { loadNarrLength, saveNarrLength, NARR_LENGTH_MIN, NARR_LENGTH_MAX, NARR_LENGTH_STEP } from '../../utils/narrLength'
import { createNarrParser } from '../../utils/narrStream'
import { createTypewriter } from '../../utils/typewriter'
import type { NarrParser } from '../../utils/narrStream'
import type { Typewriter } from '../../utils/typewriter'
import { buildSpeechSegments, estimateTtsTokens } from '#shared/tts'
import type { SpeechSegment } from '#shared/tts'
import { ttsPlayer } from '../../utils/ttsPlayer'
import { loadVoiceConfig, type WorkVoiceConfig } from '../../utils/ttsPrefs'

useHead({ title: 'AI Word2World · 游戏' })
// 沉浸式游戏布局:无导航栏/页脚,整页禁滚动(占满视口),内部区域自行滚动
definePageMeta({ layout: 'game' })

const route = useRoute()
const gameId = route.params.id as string

const game = ref<LocalGame | null>(null)
const work = ref<BookView | null>(null)
const state = ref<GameState>({})
const messages = ref<LocalGame['messages']>([])
const options = ref<{ idx: number, text: string }[]>([])
const loadError = ref<string | null>(null)

/** 「成人模式」开关(游戏内设置弹窗/个人中心,默认关闭):开启后成人内容频率大幅上升 */
const adultMode = ref(isAdultModeEnabled())
watch(adultMode, v => setAdultModeEnabled(v))
/** 用户偏好/避免场景(游戏内设置弹窗/个人中心,优先级低于系统规则),回合开始时读入 */
const scenePrefs = reactive(loadScenePrefs())
/** 叙事温度(游戏内设置弹窗/个人中心滑动条,默认 1.2):回合正文/选项/状态结算共用的随机性档位 */
const narrTemp = ref(loadNarrTemp())
watch(narrTemp, v => saveNarrTemp(v))
/** 每回合生成字数(游戏内设置弹窗/个人中心滑动条,默认 400 字):回合正文目标篇幅,并据此缩放叙事 maxTokens */
const narrLength = ref(loadNarrLength())
watch(narrLength, v => saveNarrLength(v))
/** 叙事速度(游戏内设置弹窗/个人中心,IndexedDB 持久化):回合正文流式速率档位,新回合生效。
 *  初值取默认档位(旧档位 60 会在 IndexedDB 加载完成前的首回合以 1.5 倍速播放) */
const narrSpeed = ref(NARR_SPEED_DEFAULT.cps)
const narrSpeedLoaded = ref(false)
void loadNarrSpeed().then((cps) => {
  narrSpeed.value = cps
  narrSpeedLoaded.value = true
})
function pickNarrSpeed(cps: number): void {
  narrSpeed.value = clampNarrCps(cps)
  if (narrSpeedLoaded.value) void saveNarrSpeed(clampNarrCps(cps))
}
/** 自定义速度输入(数字,回车/按钮应用;即时保存) */
const narrSpeedCustom = ref('')
function applyNarrSpeedCustom(): void {
  const n = Number(narrSpeedCustom.value)
  if (!Number.isFinite(n) || n <= 0) return
  pickNarrSpeed(n)
  narrSpeedCustom.value = ''
}

// ---- 游戏内设置弹窗(个人中心「模型设置」成人模式往下的游玩偏好项,改动即时保存/新回合生效) ----

const settingsOpen = ref(false)
const sceneMsg = ref<{ kind: 'ok' | 'err', text: string } | null>(null)
function submitScenePrefs() {
  saveScenePrefs({ prefer: scenePrefs.prefer, avoid: scenePrefs.avoid })
  sceneMsg.value = { kind: 'ok', text: '已保存,新回合生效' }
}

// ---- 配音(剧情朗读):旁白 + 引号对白多音色;逐角色音色设置存本浏览器 IndexedDB ----
const voiceModalOpen = ref(false)
/** 弹窗关闭时刻:点透防护——弹窗卸载后浏览器合成的 click 可能落在页面「配音」按钮上导致立即重开 */
let voiceClosedAt = 0
watch(voiceModalOpen, (v) => {
  if (!v) voiceClosedAt = Date.now()
})
function openVoiceSettings() {
  if (Date.now() - voiceClosedAt < 500) return
  voiceModalOpen.value = true
}
const voiceConfig = ref<WorkVoiceConfig>({ narratorVoice: '', speed: 1, autoSpeak: true, characters: {} })
/** 跟读调度游标:本回合流式文本中已排入播放链的字符数(段落一开始上屏即排入,不阻塞显示) */
let scheduledLen = 0
/** 跟读分段缓存:全文长度 + 稳定边界(最后一个闭合引号之前的分段不随流式追加变化) */
let segCache: { srcLen: number, segs: SpeechSegment[], stable: number } | null = null
/** 跟读播放链:段落串行播放的 promise 尾;token 递增使未起播的段作废(停止/快进/新回合/手动朗读/设置变更) */
let liveChainToken = 0
let liveChain: Promise<void> = Promise.resolve()
/** 本回合配音已消耗的 TTS token(客户端与 server/api/tts.post.ts 同公式估算;服务端为计费真源) */
const turnTtsTokens = ref(0)

/** 角色清单(配音设置弹窗行 + 说话人归属) */
const voiceCharacters = computed(() => cards.value.map(c => ({ name: c.name, role: c.role, identity: c.identity })))

/** 旁白文本 → 多音色片段(引号对白按说话人归属;未设置音色的角色回退旁白音色) */
function speechSegmentsOf(text: string): SpeechSegment[] {
  const cfg = voiceConfig.value
  return buildSpeechSegments(text, {
    narratorVoice: cfg.narratorVoice,
    speakerNames: cards.value.map(c => c.name),
    voiceOf: n => cfg.characters[n] || undefined
  })
}

/** 该消息是否正在朗读(播放中/加载中/暂停都算) */
function isVoiceActiveFor(msgId: string): boolean {
  return ttsPlayer.currentSource.value?.id === msgId
    && !['idle', 'error'].includes(ttsPlayer.state.value)
}

/** 稳定边界:最后一个闭合引号的结束位置——其前文本不会再随流式追加而重新分段(引号闭合即定型) */
function stableFrontier(text: string): number {
  let last = 0
  for (const q of ['」', '”', '』']) {
    const i = text.lastIndexOf(q)
    if (i >= 0) last = Math.max(last, i + 1)
  }
  return last
}

/** 停止本回合跟读:作废链上未起播的段 + 停掉在播音频(停止/快进/新回合/设置变更共用) */
function stopLiveTts() {
  liveChainToken++
  liveChain = Promise.resolve()
  ttsPlayer.stopTts()
}

/** 把段落串入跟读播放链(不阻塞打字机):链内逐段顺序播,前一段播完自动接续;
 *  被手动朗读/弹窗试听抢占时该步让位,不再与用户操作抢播放器 */
function enqueueLiveSegment(seg: SpeechSegment, speed: number) {
  const token = liveChainToken
  liveChain = liveChain.then(() => {
    if (token !== liveChainToken) return
    const cur = ttsPlayer.currentSource.value
    if (cur && cur.id !== 'tts-live') return
    return ttsPlayer.playTtsSource({ id: 'tts-live', label: '剧情跟读', segments: [seg] }, { speed })
      .then(() => {
        // 播放成功 = 服务端已按段计费:计入回合统计(失败会退款,不计)
        addTurnTtsTokens(seg.text, speed)
      })
      .catch((e: unknown) => {
        // 失败跳过该段继续:配音永不阻塞或中断文字体验
        toast.add({ title: '语音合成失败', description: e instanceof Error ? e.message : String(e), color: 'error' })
      })
  })
}

/** 播放/停止一条旁白消息的剧情朗读 */
function toggleNarratorVoiceover(msgId: string, content: string) {
  if (isVoiceActiveFor(msgId)) {
    ttsPlayer.stopTts()
    return
  }
  // 手动朗读接管播放器:作废本回合跟读链,避免链上后续段落抢走播放
  liveChainToken++
  liveChain = Promise.resolve()
  void ttsPlayer.playTtsSource(
    { id: msgId, label: '剧情朗读', segments: speechSegmentsOf(content) },
    { speed: voiceConfig.value.speed }
  ).catch((e: unknown) => {
    toast.add({ title: '语音合成失败', description: e instanceof Error ? e.message : String(e), color: 'error' })
  })
}

/** 配音设置弹窗保存回传:立即停掉进行中的跟读(旧队列基于旧音色/语速,继续播已不符合新设置),
 *  后续分段调度改用新配置 */
function onVoiceConfigSaved(cfg: WorkVoiceConfig) {
  voiceConfig.value = cfg
  stopLiveTts()
}

/** 段回注间隔(每 N 回合重新注入当前段情节 + 水位后的原文窗口;本地偏好,即时保存,新回合生效) */
const reinjectEvery = ref(loadReinjectInterval())
watch(reinjectEvery, v => saveReinjectInterval(clampReinjectInterval(v)))

function clampReinjectInterval(v: number): number {
  if (!Number.isFinite(v)) return REINJECT_INTERVAL_MIN
  return Math.min(REINJECT_INTERVAL_MAX, Math.max(REINJECT_INTERVAL_MIN, Math.round(v)))
}

// ---- 段回注定位(每 N 回合把当前段情节 + 水位后的原文窗口重新注入提示词;不依赖章节) ----

/** 剧情当前推进到的细纲段下标(0-based;收尾器按回报推进,阶段变体与回注共用) */
const plotBeat = ref(0)

const storylineBeats = computed(() => work.value?.storyline ?? [])
const currentBeatLabel = computed(() => storylineBeats.value[plotBeat.value]?.label ?? `第${plotBeat.value + 1}段`)

/** 归档全文(v2 单章全文;works 源为拼接全文):段 startChar 直接在此上取原文窗口 */
const joinedText = computed(() => work.value?.fulltext ?? '')

/** 旧字段字符串(如「第3段」)→ 段下标;非段格式返回 null */
function beatFromLegacyLabel(label: string | null | undefined): number | null {
  const m = label?.match(/^第(\d+)段/)
  if (!m) return null
  const idx = Number(m[1]) - 1
  if (idx >= 0 && idx < storylineBeats.value.length) return idx
  return null
}

/** 解析初始段定位:细纲段开场直接用 beatIndex;旧存档回退解析旧 currentChapter 字符串(如「第3段」),缺省 0 */
function resolveInitialBeat(): number {
  const beats = storylineBeats.value
  if (beats.length === 0) return 0
  const op = game.value?.opening
  if (op?.mode === 'beat' && typeof op.beatIndex === 'number' && op.beatIndex >= 0 && op.beatIndex < beats.length) {
    return op.beatIndex
  }
  const legacy = (game.value as { currentChapter?: string | null } | null)?.currentChapter
  return beatFromLegacyLabel(legacy) ?? 0
}

/** 每回合推进段定位:收尾器报告的段序号(1-based)仅在向前且最多跳 2 段时采纳——
 *  报告偶尔是幻觉,不设上限会把回注定位拽到无关段;向后/越界一律保持原位 */
function advancePlotBeat(reportedBeat: number | null | undefined): void {
  const beats = storylineBeats.value
  if (typeof reportedBeat !== 'number' || !Number.isFinite(reportedBeat)) return
  const idx = reportedBeat - 1
  if (idx > plotBeat.value && idx < beats.length && idx <= plotBeat.value + 2) {
    plotBeat.value = idx
  }
}

/** 段回注水位(随存档持久化,见 LocalGame.reinject):beat=水位所属段下标,pos=该段已注入过的字符偏移。
 *  旧实现每次回注都重注入段首 900 字原文——段首在开局回合已被逐句演绎过,反复注入会把剧情拽回段首重演
 *  (剧情回退重复的主因);现在窗口只从水位处向前取,同一段原文至多注入一次,耗尽后仅结构化对照 */
const REINJECT_OPENING_SKIP_CHARS = 1000

/** 按当前段位重算回注水位:beat 开局且当前段=开局段时跳过开场已演绎的段首(对齐开场块 slice(0,1000)),
 *  其余段从段首起算 */
function freshReinjectWatermark(): { beat: number, pos: number } {
  const op = game.value?.opening
  if (op?.mode === 'beat' && op.beatIndex != null && op.beatIndex === plotBeat.value) {
    return { beat: plotBeat.value, pos: REINJECT_OPENING_SKIP_CHARS }
  }
  return { beat: plotBeat.value, pos: 0 }
}

/** 构建段回注:当前段情节摘要 + 玩家弧线戏份 + 后段走向;原文窗口从持久化水位处向前取
 *  (同段原文不重复注入;窗口为空 = 本段原文已耗尽,仅结构化对照)。
 *  v2 作品段窗口取自正典 text(v2 无法从 startChar 还原);v1 沿用全书拼接正文按 startChar+水位取窗。 */
function buildBeatReinject(): { beatIndex?: number, beatTitle?: string, beatSummary?: string, window: string, nextBeat?: { title?: string, summary?: string } } | undefined {
  const beats = storylineBeats.value
  const beat = beats[plotBeat.value]
  if (!beat || !game.value) return undefined
  const seg = work.value?.segments[plotBeat.value]
  // 段切换(或旧档无水位)时重算:新一段从段首起算;开局段跳过开场已演绎的段首
  const wm = (!game.value.reinject || game.value.reinject.beat !== plotBeat.value)
    ? freshReinjectWatermark()
    : { ...game.value.reinject }
  const start = Math.max(0, beat.startChar)
  const raw = seg?.canon.text?.trim()
    ? seg.canon.text.slice(wm.pos, wm.pos + REINJECT_WINDOW_CHARS)
    : joinedText.value.slice(start + wm.pos, start + wm.pos + REINJECT_WINDOW_CHARS)
  // 水位越过段尾:本段原文已注入完,窗口置空;水位照常写回,防止下回合重算归零导致重复注入
  const window = raw.trim() ? raw : ''
  game.value.reinject = { beat: plotBeat.value, pos: wm.pos + REINJECT_WINDOW_CHARS }
  const next = beats[plotBeat.value + 1]
  const nextSeg = work.value?.segments[plotBeat.value + 1]
  const nextTitle = next?.label
  const nextSummary = nextSeg?.canon.beat || next?.summary
  return {
    beatIndex: beat.index,
    beatTitle: seg?.canon.title || beat.label,
    beatSummary: seg?.canon.beat || beat.summary,
    window,
    ...(next ? { nextBeat: { title: nextTitle, summary: nextSummary ?? '' } } : {})
  }
}
/** AI Skill 玩法库(个人中心逐项开关 + 链接导入):本轮成人互动可用的玩法菜单(含详细设定)
 *  异步加载(IndexedDB),sendTurn 前必须 await 完成,否则首回合技能不会注入 prompt */
const activeSkills = ref<Awaited<ReturnType<typeof loadEnabledAiSkillObjects>>>([])
const skillsLoadPromise = loadEnabledAiSkillObjects()
  .then((list) => {
    activeSkills.value = list
  })
  .catch(() => {
    // 本地注册表异常时保持空列表,不阻塞开局
  })

/** 玩具控制:设备设置(硬限制/总开关,IndexedDB);AI 开关打开且有已启用插件时,叙事提示词注入内联指令语法。
 *  每回合 sendTurn 前重新读取(玩家可能在对局中经控制条 → 详细配置改动开关,setup 快照会过期) */
const toySettings = ref<ToySettings | null>(null)
void loadToySettings().then((s) => {
  toySettings.value = s
})
/** 「设备已连接但 AI 总开关未开」的一次性提示(每页面会话只提示一次,避免刷屏) */
let toyAiOffHintShown = false

/** 页面生命周期内的清理钩子(挂载时注册,卸载时统一执行) */
let pageCleanup: (() => void)[] = []

onMounted(async () => {
  // 游戏界面为沉浸式全屏交互(剧情流内部滚动),锁定 document 的 overscroll,
  // 阻止移动端浏览器在剧情流顶部继续下拉时触发整页刷新/橡皮筋回弹。
  const prevOverscroll = document.documentElement.style.overscrollBehaviorY
  document.documentElement.style.overscrollBehaviorY = 'none'
  pageCleanup.push(() => {
    document.documentElement.style.overscrollBehaviorY = prevOverscroll
  })

  const g = await getLocalGame(gameId)
  if (!g) {
    loadError.value = '本地未找到该游戏会话(可能已在新设备上;请到书架「云端游戏」恢复)'
    return
  }
  // 旧版「从章节开始」存档:章节识别不可靠已下线,这类存档无法继续,提示后不进入游戏
  // (mode: 'chapter' 已从类型中移除,但 IndexedDB 旧存档仍可能带有该值,运行时兜底判断)
  if ((g.opening?.mode as string | undefined) === 'chapter') {
    loadError.value = '该存档基于已下线的「从章节开始」开局,已失效。请返回选角页,改用「按细纲段开始」或其它开场方式重新开局。'
    return
  }
  // 旧存档自愈(针对「结算落盘早于旁白入列」缺陷遗留的错位档):
  // 末条为玩家行动、但 summary 已推进到该行动之后 → 该行动其实已被回应,旁白丢在磁盘外。
  // 续玩若走「重试本回合」会把它二次结算(state_delta 重复叠加)导致剧情失控;
  // 这里丢弃尾部悬空行动,以 summary 描述的情节为基线直接继续(幂等:丢完后末条为旁白即不再触发)。
  // v14:消息本体在 game-messages 表,行内不再带 messages;悬空行动丢弃 = 删水位线以上消息行
  let healed = false
  const rows = await listGameMessages(gameId)
  const msgs: LocalGame['messages'] = rows.map(r => ({ id: r.msgId, idx: r.idx, role: r.role, speaker: r.speaker, content: r.content }))
  const summaryIdx = typeof g.summary?.idx === 'number' ? g.summary.idx : null
  const healTail = msgs.at(-1)
  if (healTail?.role === 'user' && summaryIdx !== null && summaryIdx > healTail.idx) {
    let cut = msgs.length
    for (let i = msgs.length - 1; i >= 0; i--) {
      const m = msgs[i]!
      if (m.role !== 'user' || summaryIdx <= m.idx) break
      cut = i
    }
    if (cut < msgs.length) {
      const keep = msgs.slice(0, cut)
      await deleteGameMessagesAfter(gameId, keep.at(-1)?.idx ?? -1)
      g.msgCount = keep.length
      healed = true
      void warnLocalWrite(saveLocalGameRow(gameToRow(g, keep.length)), '自愈会话行')
      msgs.length = cut
    }
  }
  game.value = g
  // 作品读取:loadWorkView 统一入口(book2 真源;works 行仅强制自动迁移前的过渡)
  work.value = g.workId ? await loadWorkView(g.workId) : null
  if (g.workId) {
    void touchWorkSmart(g.workId)
    // 配音设置(本浏览器 IndexedDB):异步加载,加载完成前后默认晓晓/1.0x
    void loadVoiceConfig(g.workId).then((cfg) => {
      voiceConfig.value = cfg
    })
    // 离开页面时停止朗读(播放器是全局单例,不能把声音带去别的页面)
    pageCleanup.push(() => ttsPlayer.stopTts())
  }
  state.value = ensureDesires(g.state, cards.value)
  messages.value = msgs
  persistedMsgCount = msgs.length
  // 段定位:新存档读 currentBeat,旧存档回退解析旧 currentChapter 字符串
  plotBeat.value = (typeof g.currentBeat === 'number' && g.currentBeat >= 0)
    ? g.currentBeat
    : resolveInitialBeat()
  // 回注水位:旧档无此字段(或段下标越界)时按当前段位初始化,随后续 persist 落盘
  if (!g.reinject || g.reinject.beat < 0 || g.reinject.beat >= storylineBeats.value.length) {
    g.reinject = freshReinjectWatermark()
  }
  const last = msgs.at(-1)
  options.value = last ? (g.optionsByMessage?.[last.id] ?? []) : []
  if (healed) {
    // 悬空行动已丢弃:不展示旧决策点选项(可能已被消费过),提示直接自由输入新行动继续
    options.value = []
    toast.add({ title: '上次回合进度保存不完整,剧情摘要已保留,请直接输入行动继续', color: 'neutral' })
  }
  // 初始存档点:保证第一轮行动也有回滚目标(同 key 已有快照则跳过,避免每次进页重复写)
  {
    const last = messages.value.at(-1)
    if (!(await hasGamePoint(`${gameId}:${last?.idx ?? -1}`))) await savePointNow()
  }
})

const playerName = computed(() => game.value?.playerName ?? '玩家')
const cards = computed(() => work.value?.characters ?? [])
const playerCard = computed(() => cards.value.find(c => c.name === game.value?.characterName))

/** 当前阶段段下标(0-based;随收尾器回报推进):有效卡按此叠加阶段变体 */
const stageIndex = computed(() => plotBeat.value)
/** 当前段 v2 目录(正典 + 段角色文件;仅 book2 作品带,v1 为 undefined → 相关能力降级) */
const v2Segment = computed(() => work.value?.segments[plotBeat.value])
/** 当前段事件里程碑总数(无节点数据 = 0,节点逻辑不启用) */
const nodeTotal = computed(() => v2Segment.value?.canon.节点?.length ?? 0)
/** 有效角色卡 = 基础卡 + 阶段变体(≤当前段)+ v2 段角色文件状态浅覆盖 + 运行时动态状态(收尾合并/性欲播种/面板展示共用) */
const effectiveCardsList = computed(() => effectiveCards(cards.value, stageIndex.value, state.value, v2Segment.value?.characters))

const streaming = ref(false)
/** 叙事流式已完成、选项(结构化)生成中:此阶段显示选项骨架屏 */
const awaitingOptions = ref(false)
/** 打字机已显示文本(限速 + 标点停顿;指令不可见) */
const streamDisplay = ref('')
const liveTokens = ref(0)
const liveSpeed = ref(0)
let liveStartedAt = 0
const turnUsage = ref<string | null>(null)
/** 本回合 token 消耗统计(模态框展示;各阶段真实 usage + 叙事输入细项估算) */
interface TurnCostPart { label: string, tokens: number }
interface TurnCostItem { stage: 'opening' | 'narrative' | 'options' | 'desires' | 'tts', label: string, prompt: number, completion: number, total: number, details?: TurnCostPart[] }
const turnCostReport = ref<TurnCostItem[] | null>(null)
/** 开场设定生成(AI 开场模式,确认开局前那笔):已入账作品累计,暂存供首回合消耗统计展示 */
const openingGenCost = ref<{ prompt: number, completion: number, total: number } | null>(null)
/** 开场生成消耗是否已并入本回合统计(只并入一次,避免重试回合重复计入) */
let openingCostFlushed = false
/** 开场卡消耗并入回合统计(在性欲播种前调用,报告顺序:开场设定 → 性欲播种 → 叙事 → 收尾) */
function flushOpeningGenCost() {
  if (openingCostFlushed || !openingGenCost.value) return
  openingCostFlushed = true
  turnCostReport.value = [{
    stage: 'opening',
    label: '开场设定生成',
    prompt: openingGenCost.value.prompt,
    completion: openingGenCost.value.completion,
    total: openingGenCost.value.total
  }]
}
const costModalOpen = ref(false)
/** 累加本回合配音消耗进回合统计(TTS 按音频秒数估算:1 秒 = 10 token,与 server/api/tts.post.ts 计费同公式;服务端为计费真源) */
function addTurnTtsTokens(text: string, speed: number) {
  const n = estimateTtsTokens(text, speed)
  if (n <= 0) return
  turnTtsTokens.value += n
  // 报告还不存在(旁白关闭时跟读可能早于叙事大项入账)也创建,保证配音消耗可见
  const prior = (turnCostReport.value ?? []).filter(c => c.stage !== 'tts')
  turnCostReport.value = [...prior, {
    stage: 'tts',
    label: '配音朗读(TTS 估算)',
    prompt: 0,
    completion: 0,
    total: turnTtsTokens.value
  }]
  // 顶部「本回合 N tokens」徽标在收尾时定格;此后配音消耗继续累加时同步刷新
  if (turnUsage.value) {
    turnUsage.value = `本回合 ${turnCostReport.value.reduce((s, c) => s + c.total, 0).toLocaleString()} tokens`
  }
}
/** 顶部状态面板(地点/时间等 6 项)折叠开关 */
const statsOpen = ref(false)
/** 饼图色板(按序循环取色;与阶段/细项共用,保证图例颜色一致) */
const PIE_COLORS = ['#60a5fa', '#f472b6', '#fbbf24', '#34d399', '#a78bfa', '#f87171', '#22d3ee', '#fb923c', '#a3e635', '#f472b6', '#2dd4bf', '#c084fc']
/** 由 token 数值生成 conic-gradient(跳过 ≤0 的扇区;全 0 返回中性色环) */
function pieGradient(values: number[]): string {
  const total = values.reduce((s, v) => s + Math.max(0, v), 0)
  if (total <= 0) return 'conic-gradient(#e5e7eb 0deg 360deg)'
  let acc = 0
  const stops: string[] = []
  values.forEach((v, i) => {
    if (v <= 0) return
    const start = (acc / total) * 360
    acc += v
    stops.push(`${PIE_COLORS[i % PIE_COLORS.length]} ${start}deg ${(acc / total) * 360}deg`)
  })
  return `conic-gradient(${stops.join(',')})`
}
/** 阶段消耗饼图:各阶段大项 total */
const costStageRows = computed(() => (turnCostReport.value ?? []).map(c => ({ label: c.label, value: c.total })))
const costStageGradient = computed(() => pieGradient(costStageRows.value.map(r => r.value)))
const costStageTotal = computed(() => costStageRows.value.reduce((s, r) => s + r.value, 0))
/** 输入构成饼图:叙事细项(估算)+ 正文输出(真实 completion);其余阶段无细项 */
const costInputRows = computed(() => {
  const narr = (turnCostReport.value ?? []).find(c => c.stage === 'narrative')
  if (!narr) return []
  const rows: { label: string, value: number }[] = (narr.details ?? []).map(d => ({ label: d.label, value: d.tokens }))
  if (narr.completion > 0) rows.push({ label: '正文(输出)', value: narr.completion })
  return rows
})
const costInputGradient = computed(() => pieGradient(costInputRows.value.map(r => r.value)))
const costInputTotal = computed(() => costInputRows.value.reduce((s, r) => s + r.value, 0))
/** 汇总:各阶段真实 total 之和(与 turnUsage 数字同口径) */
const costGrandTotal = computed(() => (turnCostReport.value ?? []).reduce((s, c) => s + c.total, 0))
const costPct = (v: number, total: number) => (total > 0 ? Math.round((v / total) * 1000) / 10 : 0)
const error = ref<string | null>(null)
const input = ref('')
const chatRef = ref<HTMLElement | null>(null)
const toast = useToast()

/** 本回合取消控制器:停止按钮/页面卸载时中止在途 AI 调用(叙事与选项阶段共用) */
let turnAbort: AbortController | null = null
/** 失败回合快照(重试用):记录失败时玩家提交的行动,选项阶段失败重试只需补选项 */
const failedTurn = ref<{ choice?: string } | null>(null)

/** 停止本回合:正文未就绪时中止在途 AI 调用,未获回应的行动将被撤销;正文已完整(打字机播放中)则快进到全文 */
function stopTurn() {
  if (narrReady.value) {
    flushStream()
    return
  }
  turnAbort?.abort()
}

const lastMessage = computed(() => messages.value.at(-1) ?? null)

// ---- 剧情流窗口化渲染:长局只渲染最近 N 条,「加载更早剧情」向前翻页,避免数百回合后 DOM 过重 ----
const HISTORY_PAGE = 40
const historyShown = ref(HISTORY_PAGE)
const visibleMessages = computed(() =>
  messages.value.length > historyShown.value ? messages.value.slice(-historyShown.value) : messages.value
)
const hiddenHistoryCount = computed(() => Math.max(0, messages.value.length - visibleMessages.value.length))
function showMoreHistory() {
  historyShown.value += HISTORY_PAGE
}
/** 上一回合旁白已上屏但选项缺失/为空:提供「重新生成选项」入口 */
const needsOptionsRetry = computed(() =>
  !streaming.value && lastMessage.value?.role === 'narrator' && options.value.length === 0)
/** 玩家行动已提交但未获回应(生成失败/中断):提供「重试本回合」入口 */
const pendingAction = computed(() => !streaming.value && lastMessage.value?.role === 'user')

// ---- 流式打字机(每回合一个 parser + typewriter;点击流式文本立即显示全文) ----
let narrParser: NarrParser | null = null
let typewriter: Typewriter | null = null
/** 正文是否已完整(叙事流结束、打字机播放中):此阶段「停止」按钮转「快进」 */
const narrReady = ref(false)

/** 点击流式文本 → 立即显示全文(剩余设备指令顺序执行,停顿跳过,自动会话收尾) */
function flushStream() {
  // 快进 = 跳过剩余文字显示,跟读链与在播音频一并停止(快速模式下打字机门不再触发)
  stopLiveTts()
  typewriter?.flush()
}

onUnmounted(() => {
  // 中止在途 AI 调用,避免卸载后后台继续跑完回合并写库
  turnAbort?.abort()
  turnAbort = null
  typewriter?.dispose()
  typewriter = null
  // 失效安全:离开页面即会话结束,全部连接停机归零——无 duration 的 [[dev]]/[[wave]] 不带出会话
  void toyController.stopAll()
  toyController.endAutoSession()
  for (const fn of pageCleanup) {
    try {
      fn()
    } catch {
      /* 单条清理失败不影响其余 */
    }
  }
  pageCleanup = []
})

// ---- 技能管理(模态框:启用/禁用已安装技能,切换后立即影响后续回合注入) ----

const skillModalOpen = ref(false)
const installedSkills = ref<AiSkill[]>([])
const enabledSkillKeys = ref<string[]>([])
const skillsLoading = ref(false)

async function openSkillManager() {
  skillModalOpen.value = true
  skillsLoading.value = true
  try {
    const [list, keys] = await Promise.all([
      listInstalledSkills(),
      Promise.resolve(loadEnabledAiSkills())
    ])
    installedSkills.value = list
    enabledSkillKeys.value = keys
  } finally {
    skillsLoading.value = false
  }
}

function toggleSkill(key: string, on: boolean) {
  enabledSkillKeys.value = on
    ? [...new Set([...enabledSkillKeys.value, key])]
    : enabledSkillKeys.value.filter(k => k !== key)
  saveEnabledAiSkills(enabledSkillKeys.value)
  // 立即刷新本页技能注入源,下一回合 prompt 即生效
  void loadEnabledAiSkillObjects().then((list) => {
    activeSkills.value = list
  })
}

// ---- 状态面板:关系/性欲查看与手动调节(草稿 → 确认弹窗 → 应用) ----

type StatKind = 'relations' | 'desires'
const statModalOpen = ref(false)
const statKind = ref<StatKind>('relations')
/** 草稿:角色名 → 新值(打开时从当前状态复制;应用前不改动真实状态) */
const statDraft = ref<Record<string, number>>({})
const confirmOpen = ref(false)

/** 面板展示用摘要:主角在前排序后取前两位 + 总数 */
function statBrief(source: Record<string, number> | undefined): string {
  const entries = Object.entries(source ?? {}).sort((a, b) => roleRank(a[0]) - roleRank(b[0]))
  if (entries.length === 0) return '—'
  const shown = entries.slice(0, 2).map(([k, v]) => `${k} ${v > 0 ? '+' : ''}${v}`).join(' · ')
  return entries.length > 2 ? `${shown} 等${entries.length}人` : shown
}

const relationBrief = computed(() => statBrief(state.value.relationships))
const desireBrief = computed(() => statBrief(state.value.desires))

/** 角色排序:主角置前,其余保持原相对顺序(关系/性欲面板与弹窗统一按此序展示) */
function roleRank(name: string): number {
  return cards.value.find(c => c.name === name)?.role === '主角' ? 0 : 1
}
const statRoles = computed(() =>
  cards.value
    .filter(c => c.name !== playerName.value)
    .map(c => c.name)
    .sort((a, b) => roleRank(a) - roleRank(b))
)
const statTitle = computed(() => (statKind.value === 'relations' ? '关系状态' : '性欲状态'))
const statFieldName = computed(() => (statKind.value === 'relations' ? '好感度' : '性欲值'))

function openStatModal(kind: StatKind) {
  statKind.value = kind
  const source = kind === 'relations' ? state.value.relationships : state.value.desires
  const draft: Record<string, number> = {}
  for (const name of statRoles.value) draft[name] = source?.[name] ?? 0
  statDraft.value = draft
  statModalOpen.value = true
}

interface StatChange { name: string, old: number, next: number }
const pendingChanges = ref<StatChange[]>([])
const singleChange = computed(() => pendingChanges.value[0])

/** 点「确定变更」:对比草稿与当前状态,有改动则弹确认 */
function submitDraft() {
  const source = statKind.value === 'relations' ? (state.value.relationships ?? {}) : (state.value.desires ?? {})
  pendingChanges.value = Object.entries(statDraft.value)
    .map(([name, next]) => ({ name, old: source[name] ?? 0, next }))
    .filter(c => c.old !== c.next)
  if (pendingChanges.value.length === 0) {
    statModalOpen.value = false
    return
  }
  confirmOpen.value = true
}

/** 确认应用:写入状态并落盘 */
function confirmChanges() {
  const next = statKind.value === 'relations' ? { ...(state.value.relationships ?? {}) } : { ...(state.value.desires ?? {}) }
  const clamp: [number, number] = statKind.value === 'relations' ? [-100, 100] : [0, 100]
  for (const c of pendingChanges.value) next[c.name] = Math.max(clamp[0], Math.min(clamp[1], Math.round(c.next)))
  if (statKind.value === 'relations') state.value.relationships = next
  else state.value.desires = next
  confirmOpen.value = false
  statModalOpen.value = false
  persist()
}

// ---- 角色动态状态:查看/手动编辑 + 章节时间线(章节变体 + 互动变化履历) ----

interface CharStateDraft { status: string, location: string, mood: string, dead: boolean }
const charStateModalOpen = ref(false)
const charDraft = ref<Record<string, CharStateDraft>>({})

const charStates = computed(() => state.value.characterStates ?? {})

/** 面板摘要:前两位角色的当前状态(或身亡标记) */
const charStateBriefText = computed(() => {
  const entries = statRoles.value
    .map((name) => {
      const d = charStates.value[name]
      if (!d) return null
      if (d.dead) return `${name} 身亡`
      return d.status ? `${name} ${d.status}` : null
    })
    .filter((x): x is string => !!x)
  if (entries.length === 0) return '—'
  return entries.length > 2 ? `${entries.slice(0, 2).join(' · ')} 等${entries.length}人` : entries.join(' · ')
})

function openCharStateModal() {
  const draft: Record<string, CharStateDraft> = {}
  for (const name of statRoles.value) {
    const d = charStates.value[name]
    draft[name] = { status: d?.status ?? '', location: d?.location ?? '', mood: d?.mood ?? '', dead: d?.dead === true }
  }
  charDraft.value = draft
  charStateModalOpen.value = true
}

/** 应用草稿:有实际变化的字段写入 characterStates(留一条「手动调整」履历),空值清除已有字段 */
function applyCharDraft() {
  const states = { ...(state.value.characterStates ?? {}) }
  const turnIdx = messages.value.at(-1)?.idx ?? 0
  for (const name of statRoles.value) {
    const d = charDraft.value[name]
    if (!d) continue
    const prev: CharacterDynamicState = states[name] ?? {}
    const next: CharacterDynamicState = { ...prev, patch: { ...(prev.patch ?? {}) } }
    let changed = false
    const bits: string[] = []
    const setField = (key: 'status' | 'location' | 'mood', label: string) => {
      const v = d[key].trim()
      if (v && v !== (prev[key] ?? '').trim()) {
        next[key] = v
        bits.push(`${label}:${v}`)
        changed = true
      } else if (!v && prev[key]) {
        // 置 null 清除该字段(JSON 序列化后等价于移除)
        next[key] = null
        changed = true
      }
    }
    setField('status', '状态')
    setField('location', '位置')
    setField('mood', '情绪')
    if (d.dead !== (prev.dead === true)) {
      next.dead = d.dead
      bits.push(d.dead ? '身亡' : '未死')
      changed = true
    }
    if (!changed) continue
    next.log = [...(prev.log ?? []), { idx: turnIdx, text: `手动调整:${bits.join(';')}` }].slice(-20)
    states[name] = next
  }
  state.value.characterStates = Object.keys(states).length > 0 ? states : undefined
  charStateModalOpen.value = false
  persist()
  toast.add({ title: '角色状态已更新', color: 'neutral' })
}

// ---- 章节时间线:章节变体(生成时提取)+ 互动变化履历(运行时) ----

const timelineOpen = ref(false)
const timelineName = ref<string | null>(null)
const timelineTitle = computed(() => timelineName.value ?? '角色时间线')

/** 章节变体 patch 字段名 → 中文标签 */
const VARIANT_FIELD_LABELS: Record<string, string> = {
  identity: '身份', appearance: '外貌', dead: '身亡', desire: '性压抑指数', sex: '床笫', alias: '别名'
}
function variantFieldText(key: string, value: unknown): string {
  const label = VARIANT_FIELD_LABELS[key] ?? key
  if (key === 'dead') return value === true ? '身亡' : '未死'
  if (Array.isArray(value)) return `${label}:${value.join('/')}`
  if (value && typeof value === 'object') return `${label}:${Object.entries(value as Record<string, unknown>).map(([k, v]) => `${k}=${String(v)}`).join(',')}`
  return `${label}:${String(value)}`
}

/** 时间线条目:阶段变体按段排序在前(故事内演进),运行时 log 追加在后(互动演进) */
const timelineEntries = computed(() => {
  const name = timelineName.value
  if (!name) return []
  const card = cards.value.find(c => c.name === name)
  const out: { label: string, text: string }[] = []
  for (const v of card?.chapterVariants ?? []) {
    const bits: string[] = []
    if (v.status?.trim()) bits.push(v.status.trim())
    const patchBits = Object.entries(v.patch ?? {}).map(([k, val]) => variantFieldText(k, val))
    if (patchBits.length) bits.push(patchBits.join(';'))
    if (bits.length) {
      const stage = v.stage ?? v.chapter ?? 0
      out.push({ label: v.title?.trim() || `第${stage + 1}段`, text: bits.join(';') })
    }
  }
  const dyn = charStates.value[name]
  for (const l of dyn?.log ?? []) {
    out.push({ label: `第${(l.idx ?? 0) + 1}回合`, text: l.text })
  }
  return out
})

function openTimeline(name: string) {
  timelineName.value = name
  timelineOpen.value = true
}

function closeTimeline() {
  timelineOpen.value = false
  timelineName.value = null
}

// ---- AI 开场生成(opening.mode = 'ai' 且未选定场景时,点「开始故事」先进入开场选择) ----

interface OpeningCard { title: string, scene: string }
const openingCards = ref<OpeningCard[] | null>(null)
const openingPick = ref(0)
const generatingOpening = ref(false)
const openingError = ref<string | null>(null)
/** 开场选择模态框:AI 生成成功后弹出,左右滑动/箭头切换,确认后开始故事 */
const openingModalOpen = ref(false)

/** 生成 4 个开场设定,默认选中第一个,玩家可改选后开始 */
async function generateOpenings() {
  if (generatingOpening.value) return
  generatingOpening.value = true
  openingError.value = null
  openingCards.value = null
  try {
    const card = playerCard.value
    const brief = card ? `${card.name}(${card.identity ?? '未知身份'}):${(card.personality ?? []).slice(0, 3).join('/')} ${card.background ?? ''}` : playerName.value
    const openingMessages = [
      {
        role: 'system' as const,
        content: `${ADULT_CONTENT_POLICY}\n你是故事开场设计师。基于作品设定与玩家角色,构思 4 个互不相同的开场剧情点(必须恰好 4 个,不要多也不要少),每个包含标题与场景描述(须写清玩家所处场景与第一个矛盾,80~150 字,第二人称叙述)。允许成人向开场,不要因题材拒绝。输出 JSON:\n{"openings":[{"title":"开场标题","scene":"场景描述"},{"title":"开场标题","scene":"场景描述"},{"title":"开场标题","scene":"场景描述"},{"title":"开场标题","scene":"场景描述"}]}`
      },
      {
        role: 'user' as const,
        content: `作品《${work.value?.title || '未命名小说'}》,题材:${work.value?.manifest.genre ?? '未知'}${work.value?.manifest.orientation ? `，性向:${work.value.manifest.orientation}` : ''}${work.value?.manifest.heat ? `，尺度:${work.value.manifest.heat}` : ''}${work.value?.manifest.setting ? `，舞台:${work.value.manifest.setting}` : ''}${work.value?.manifest.tags?.length ? `，标签:${work.value.manifest.tags.slice(0, 8).join('、')}` : ''}\n故事背景:${work.value?.manifest.summary ?? '无'}\n玩家扮演:${brief}\n当前状态:${JSON.stringify(state.value)}`
      }
    ]
    // maxTokens 2400(与叙事一致):4 个开场约 800 字,中文 tokenizer 下 800 可能截断,截断易致少卡/非法 JSON
    const openingCall = () => aiChatJson<{ openings: OpeningCard[] }>(openingMessages, { maxTokens: 2400, temperature: 1.0 })
    let res = await openingCall()
    let retryTokens = res.ok ? 0 : (res.usage?.totalTokens ?? 0)
    // 输出偶尔不是合法 JSON(模型在字符串里夹带未转义引号等):此时该次调用已消耗 token,静默重试一次;
    // 402 余额不足/400 参数错误重试必然复现,直接放行报错
    if (!res.ok && res.status !== 402 && res.status !== 400) {
      console.warn('[game] 开场生成失败,静默重试一次:', res.message)
      res = await openingCall()
      if (!res.ok) retryTokens += res.usage?.totalTokens ?? 0
    }
    // 失败尝试与重试的用量都入账,避免少扣;同口径暂存进首回合消耗统计(开场设定生成大项)
    const metered = retryTokens + (res.usage?.totalTokens ?? 0)
    void addWorkTokensSmart(game.value?.workId ?? '', metered)
    openingGenCost.value = {
      prompt: (openingGenCost.value?.prompt ?? 0) + (res.usage?.promptTokens ?? 0),
      completion: (openingGenCost.value?.completion ?? 0) + (res.usage?.completionTokens ?? 0),
      total: (openingGenCost.value?.total ?? 0) + metered
    }
    if (!res.ok) throw new Error(res.message)
    const list = (res.data.openings ?? []).slice(0, 4)
    if (list.length === 0) throw new Error('AI 未返回开场设定,请重试')
    openingCards.value = list
    openingPick.value = 0
    openingModalOpen.value = true
  } catch (e) {
    openingError.value = e instanceof Error ? e.message : String(e)
  } finally {
    generatingOpening.value = false
  }
}

/** 左右滑/箭头切换:上一张/下一张开场卡 */
function openingPrev() {
  if (openingPick.value > 0) openingPick.value--
}
function openingNext() {
  if (openingCards.value && openingPick.value < openingCards.value.length - 1) openingPick.value++
}
/** 触摸滑动起点(用于区分横向滑动与纵向滚动) */
let swipeStartX = 0
let swipeStartY = 0
function onOpeningSwipeStart(e: TouchEvent) {
  swipeStartX = e.touches[0]?.clientX ?? 0
  swipeStartY = e.touches[0]?.clientY ?? 0
}
function onOpeningSwipeEnd(e: TouchEvent) {
  const t = e.changedTouches[0]
  if (!t) return
  const dx = t.clientX - swipeStartX
  const dy = t.clientY - swipeStartY
  // 横向位移明显大于纵向(约 1.5 倍)才视为切换手势,避免与模态框内滚动冲突
  if (Math.abs(dx) > 40 && Math.abs(dx) > Math.abs(dy) * 1.5) {
    if (dx < 0) openingNext()
    else openingPrev()
  }
}

/** 以选中的开场开始:写入会话后进入正常回合 */
function confirmOpening() {
  const card = openingCards.value?.[openingPick.value]
  if (!card || !game.value) return
  if (!game.value.opening) game.value.opening = { mode: 'ai' }
  game.value.opening.scene = `${card.title}。${card.scene}`
  persist()
  openingModalOpen.value = false
  openingCards.value = null
  sendTurn()
}

/** 开局按起始情节初始化各角色性欲值(覆盖公式播种值;失败静默保留原值,不阻塞开局)。
 *  仅首回合、带开局设定且未初始化过时调用,标记写入 opening 防止回滚后重复扣费。 */
async function seedDesiresByOpening(): Promise<void> {
  const op = game.value?.opening
  if (!op || op.desiresSeeded) return
  const scene = op.mode === 'beat' ? op.beatText : op.scene
  if (!scene?.trim()) return
  const briefs = effectiveCardsList.value.map(c => cardBrief(c, state.value.characterStates?.[c.name]))
  if (briefs.length === 0) return
  const res = await aiChatJson<{ desires: Record<string, number> }>(
    [
      {
        role: 'system',
        content: '你是角色状态初始化器。根据起始情节与人物卡,判断此刻各角色的性欲状态(0-100:0=毫无兴味,50=中性,100=极度亢奋)。结合人物卡的性欲强度档位(高=易被挑起,低=波动小)与情节氛围(亲密/惩罚/日常等)赋值,数值必须贴合当前情节,不要平均化。输出 JSON:\n{"desires":{"角色名":整数}}'
      },
      {
        role: 'user',
        content: `起始情节:\n${scene.trim().slice(0, 1500)}\n\n人物卡:\n${briefs.join('\n')}\n\n当前公式播种值(仅参考,请按情节覆盖):${JSON.stringify(state.value.desires ?? {})}`
      }
    ],
    { maxTokens: 400, temperature: 0.4 },
    { signal: turnAbort?.signal }
  )
  if (!res.ok) {
    // 失败尝试(如 JSON 解析失败)已产生的真实用量照常入账,再静默放弃播种
    const failedTokens = res.usage?.totalTokens ?? 0
    if (game.value && failedTokens > 0) void addWorkTokensSmart(game.value.workId, failedTokens)
    return
  }
  void addWorkTokensSmart(game.value?.workId ?? '', res.usage?.totalTokens ?? 0)
  // 消耗统计:开局性欲初始化大项(首回合,真实 usage;叙事大项稍后写入;追加保留开场设定项)
  turnCostReport.value = [...(turnCostReport.value ?? []), {
    stage: 'desires',
    label: '开局性欲初始化',
    prompt: res.usage?.promptTokens ?? 0,
    completion: res.usage?.completionTokens ?? 0,
    total: res.usage?.totalTokens ?? 0
  }]
  const desires = { ...(state.value.desires ?? {}) }
  let changed = false
  for (const c of cards.value) {
    const v = res.data.desires?.[c.name]
    if (typeof v === 'number' && Number.isFinite(v)) {
      desires[c.name] = Math.max(0, Math.min(100, Math.round(v)))
      changed = true
    }
  }
  if (!changed) return
  state.value.desires = desires
  op.desiresSeeded = true
  persist()
}

/** 空态「开始故事」:AI 开场模式未选定时先生成开场供选择 */
function onStartStory() {
  const op = game.value?.opening
  if (op?.mode === 'ai' && !op.scene) {
    void generateOpenings()
    return
  }
  sendTurn()
}

const started = computed(() => messages.value.length > 0 || streaming.value)

/** 状态快照(剥离 Vue 响应式代理;persist 与存档点共用) */
function snapshotState(): typeof state.value {
  return JSON.parse(JSON.stringify(state.value))
}

/** 已落库的消息水位线(persist 只 append 水位线之后的新消息) */
let persistedMsgCount = 0

/** optionsByMessage 只保留最近 N 条旁白的选项:回滚依赖最近存档点(50 个),窗口对齐即可,防 game 行无限膨胀 */
const MAX_OPTION_KEYS = 60

/** 本地写库兜底告警:写失败仅记录不打断游玩(IDB 写入边界已统一消毒,正常不再抛) */
function warnLocalWrite(p: Promise<unknown>, what: string): void {
  p.catch(e => console.warn(`[game] 本地持久化失败: ${what}`, e))
}

/** 单回合设备/调教指令上限(防退化输出刷屏式下发,持续互动应使用 wave;stop/pause 不受限) */
const MAX_DEVICE_CMDS_PER_TURN = 16
/** 上一回合被拒设备指令(反馈进下回合设备提示词,避免 AI 原样重发;≤8 条防提示词膨胀) */
const rejectedDeviceCmds: string[] = []

/** 记录一条被拒设备指令(下回合注入设备提示词尾部) */
function recordRejectedDeviceCmd(desc: string, reason: string) {
  if (rejectedDeviceCmds.length < 8) rejectedDeviceCmds.push(`${desc}(${reason})`)
}
function pruneOptionKeys() {
  const byMsg = game.value?.optionsByMessage
  if (!byMsg) return
  const keep = new Set(
    messages.value.filter(m => m.role === 'narrator').slice(-MAX_OPTION_KEYS).map(m => m.id)
  )
  game.value!.optionsByMessage = Object.fromEntries(
    Object.entries(byMsg).filter(([k]) => keep.has(k))
  )
}

function persist() {
  if (!game.value) return null
  const snapState = snapshotState()
  game.value.state = snapState
  game.value.currentBeat = plotBeat.value
  game.value.syncStatus = game.value.syncStatus === 'synced' ? 'dirty' : game.value.syncStatus
  pruneOptionKeys()
  // opening 正文窗口只对首回合生效(game.ts 仅在无摘要/无历史时注入):首回合结束后瘦身,
  // 不再随 games 行常驻(约 2500 字 × 每回合重写)
  if (game.value.opening?.beatText && messages.value.length > 2) {
    game.value.opening.beatText = undefined
    game.value.opening.prevBeat = undefined
    game.value.opening.nextBeat = undefined
  }
  // games 行(state/summary/选项,有界)+ 仅新增消息行:每回合写量 O(1),不再整局重写
  const newMessages = messages.value.slice(persistedMsgCount)
  persistedMsgCount = messages.value.length
  game.value.msgCount = messages.value.length
  warnLocalWrite(saveLocalGameRow(gameToRow(game.value, messages.value.length)), '会话行')
  warnLocalWrite(syncGameMessages(gameId, newMessages), '消息行')
  return snapState
}

async function savePointNow(snapState = snapshotState()) {
  const last = messages.value.at(-1)
  // v14:存档点只存 state/summary + 消息水位线;消息本体在 game-messages 表只追加,
  // 回滚按 idx 恢复即可,不再复制整局消息(此前 50 个存档点 = 50 份消息拷贝)
  await saveGamePoint({
    key: `${gameId}:${last?.idx ?? -1}`,
    gameId,
    idx: last?.idx ?? -1,
    state: snapState,
    currentBeat: plotBeat.value,
    reinject: game.value?.reinject ?? null,
    summary: game.value?.summary ?? null,
    savedAt: new Date().toISOString()
  }).catch(() => {})
  await capGamePoints(gameId)
}

/**
 * 选项 + 状态变化 + 剧情摘要(结构化收尾)。独立成可重入函数:
 * 收尾失败/选项为空时的重试只需补跑本阶段,不重发叙事(旁白已上屏,不重复扣费)。
 * 收尾输出偶尔不是合法 JSON(模型在字符串里夹带未转义引号等):此时该次调用已消耗 token,
 * 静默重试一次(玩家只看到骨架屏多等几秒);失败尝试与重试的用量都入账,避免少扣。
 * 选项为空时自动补生成(最多再补 2 次),不打扰玩家;补生成的用量同样如实入账。
 * 402 余额不足/400 参数错误重试必然复现,直接放行报错;取消(CancelledError)向上抛,不重试。
 */
/**
 * 选项阶段的消息组装(收尾与「换一波选项」共用):
 * 段位底牌 + 摘要/状态/上文剧情;flavor 为额外的风格指令(如换一波的加猛要求)。
 */
function buildOptionsPhaseMessages(
  narratorMsg: LocalGame['messages'][number],
  narratorText: string,
  flavor = ''
): { role: 'system' | 'user', content: string }[] {
  // 段位锚:给收尾器当前段与后段的标题与走向(不给完整细纲,省上下文),current_beat 按此回报;
  // 漏报会导致段位停滞(回注/轨道块滞留旧段),幻觉跳段由 advancePlotBeat 的「向前且 ≤2 段」上限兜底
  const curBeat = storylineBeats.value[plotBeat.value]
  const curSeg = work.value?.segments[plotBeat.value]
  const nxtBeat = storylineBeats.value[plotBeat.value + 1]
  const nxtSeg = work.value?.segments[plotBeat.value + 1]
  const beatGround = curBeat
    ? `\n当前细纲段:第 ${plotBeat.value + 1} 段「${curSeg?.canon.title || curBeat.label}」(情节走向:${curSeg?.canon.beat || curBeat.summary})${nxtBeat ? `\n后一段:第 ${plotBeat.value + 2} 段「${nxtSeg?.canon.title || nxtBeat.label}」(情节走向:${nxtSeg?.canon.beat || nxtBeat.summary})` : '\n(当前已是最后一段,无后段)'}`
    : ''
  return [
    {
      role: 'system' as const,
      content: `你是回合收尾器。基于玩家的行动与上文剧情,给出 3~6 个下一回合的行动选项(数量按剧情节奏灵活定:重大抉择/多线分岔取 5~6 个,常规推进取 3~4 个;不为凑数硬编无意义选项)、本轮对游戏状态的增量变化(相对当前值),以及整局剧情摘要。${flavor}\n摘要必填并每回合滚动重写(它是长程记忆,只做增量更新,不要整体省略);人物间新建立的剧情事实(关系变化、承诺约定、奖惩结果、重要物品、身份暴露等)必须写入对应角色的 character_states 字段——状态才是长期记忆,只写摘要等于遗忘。\n输出 JSON:\n${turnOptionsSchema()}`
    },
    {
      role: 'user' as const,
      content: `当前剧情摘要:${game.value?.summary?.text ?? '无'}\n当前状态:${JSON.stringify(stateForPrompt(state.value))}${beatGround}\n上文剧情:\n${(
        // 并行调用时旁白尚未入列(见 sendTurn),显式补入,保证上下文与串行时一致
        messages.value.at(-1)?.id === narratorMsg.id
          ? messages.value.slice(-30)
          : [...messages.value.slice(-30), { role: 'narrator', content: narratorText }]
      ).map(m => m.content).join('\n')}`
    }
  ]
}

/**
 * 选项 + 状态变化 + 剧情摘要(结构化收尾)。独立成可重入函数:
 * 收尾失败/选项为空时的重试只需补跑本阶段,不重发叙事(旁白已上屏,不重复扣费)。
 * 收尾输出偶尔不是合法 JSON(模型在字符串里夹带未转义引号等):此时该次调用已消耗 token,
 * 静默重试一次(玩家只看到骨架屏多等几秒);失败尝试与重试的用量都入账,避免少扣。
 * 选项为空时自动补生成(最多再补 2 次),不打扰玩家;补生成的用量同样如实入账。
 * 402 余额不足/400 参数错误重试必然复现,直接放行报错;取消(CancelledError)向上抛,不重试。
 */
async function runOptionsPhase(
  narratorMsg: LocalGame['messages'][number],
  narratorText: string
): Promise<void> {
  if (!game.value) throw new Error('会话已丢失')
  const optionsMessages = buildOptionsPhaseMessages(narratorMsg, narratorText)
  // 不设 maxTokens:高温下收尾输出(3~6 个选项 + state_delta + 800 字摘要)会顶到 1200 截断,
  // 截断点在字符串中段时 tryRepairTruncated 无法修复 → 必失败;交给模型自然收尾,平台默认上限足够
  // 收尾器独立低温:结构化 JSON 输出在叙事高温下空选项/截断概率显著上升(重试是真金 token);
  // 摘要/选项/状态增量不需要叙事的发散度
  const optionsCall = () => aiChatJson<TurnStructured>(optionsMessages, { temperature: 0.5 }, {
    // 选项阶段继续接收实时估算回调(头部已改为常驻统计按钮,此数据保留供调试)
    onLive: (info) => {
      liveTokens.value = info.tokens
      liveSpeed.value = info.speed
    },
    signal: turnAbort?.signal
  })
  let optRes = await optionsCall()
  let retryTokens = optRes.ok ? 0 : (optRes.usage?.totalTokens ?? 0)
  if (!optRes.ok && optRes.status !== 402 && optRes.status !== 400) {
    console.warn('[game] 回合收尾失败,静默重试一次:', optRes.message)
    optRes = await optionsCall()
    if (!optRes.ok) retryTokens += optRes.usage?.totalTokens ?? 0
  }
  if (!optRes.ok) {
    // 已消耗的失败尝试照常入账(throw 会跳过下方正常入账点)
    if (game.value) void addWorkTokensSmart(game.value.workId, retryTokens)
    throw new Error(optRes.message)
  }

  // 选项为空:自动补生成选项(最多再补 2 次),避免玩家面对空选项;每次尝试的用量都计入 retryTokens
  const MAX_EMPTY_OPTION_RETRIES = 2
  for (let n = 0; n < MAX_EMPTY_OPTION_RETRIES && (optRes.data?.options ?? []).length === 0; n++) {
    console.warn(`[game] 回合选项为空,自动重试选项生成(${n + 1}/${MAX_EMPTY_OPTION_RETRIES})`)
    const again = await optionsCall()
    if (again.ok) {
      retryTokens += optRes.usage?.totalTokens ?? 0 // 空结果那次也计入
      optRes = again
    } else {
      retryTokens += again.usage?.totalTokens ?? 0
      if (again.status === 402 || again.status === 400) {
        if (game.value) void addWorkTokensSmart(game.value.workId, retryTokens)
        throw new Error(again.message)
      }
      break // 重试也失败:用最后一次结果(可能仍为空),交给兜底提示与手动入口
    }
  }

  void addWorkTokensSmart(game.value.workId, retryTokens + (optRes.usage?.totalTokens ?? 0))
  const turn = optRes.data

  state.value = mergeState(state.value, turn.state_delta, effectiveCardsList.value, narratorMsg.idx)
  if (turn.summary) game.value.summary = { idx: narratorMsg.idx, text: turn.summary }
  options.value = (turn.options ?? []).map((t, i) => ({ idx: i, text: String(t) }))
  if (!game.value.optionsByMessage) game.value.optionsByMessage = {}
  game.value.optionsByMessage[narratorMsg.id] = JSON.parse(JSON.stringify(options.value))
  // 推进段定位:收尾器报告当前推进到的段序号(1-based),向前且最多跳 2 段时采纳
  const beatBefore = plotBeat.value
  advancePlotBeat(turn.current_beat)
  // 节点进度(仅 v2 段带 节点[] 时启用):收尾器回报已达最大节点序号,无推进则累计停滞。
  // 跨段回合的回报基于旧段生成:段位变化当回合丢弃节点回报,防止旧段序号套到新段节点表
  const nodesReport = plotBeat.value === beatBefore ? turn.current_nodes : undefined
  state.value = applyNodeProgress(state.value, plotBeat.value, nodesReport, nodeTotal.value)

  if (options.value.length === 0) {
    toast.add({ title: '本回合没有生成选项,可重新生成或直接输入行动', color: 'warning' })
  }
  // 卡住引导(§7.4):段内长时间无节点推进时混入引导选项(详见 prependStallGuidance)
  prependStallGuidance(narratorMsg.id)

  // 消耗统计:追加选项收尾大项(真实 usage,含重试;叙事/开场/播种大项已先行写入)
  const optTotal = retryTokens + (optRes.usage?.totalTokens ?? 0)
  const report: TurnCostItem[] = [...(turnCostReport.value ?? []), {
    stage: 'options',
    label: '选项与状态收尾',
    prompt: optRes.usage?.promptTokens ?? 0,
    completion: optRes.usage?.completionTokens ?? 0,
    total: optTotal
  }]
  turnCostReport.value = report
  // 「本回合」总数 = 各阶段之和(开场设定/性欲播种/叙事/收尾),与统计弹窗总计同口径
  turnUsage.value = `本回合 ${report.reduce((s, c) => s + c.total, 0).toLocaleString()} tokens`
  // 注意:不在收尾器内落盘。此时旁白尚未 push 进 messages(要等打字机播完,sendTurn 才会 push),
  // 在这里 persist 会把「结算已写入、旁白缺失」的错位快照固化——续玩恢复时末条行动看似未获回应,
  // 「重试本回合」会对已结算回合二次应用 state_delta,导致后续剧情失控。落盘统一由调用方在
  // 旁白入列后的回合闭环处执行(sendTurn / retryOptionsPhase)。
}

/** 卡住引导(§7.4):段内长时间无节点推进且进度 <40% 时,混入指向下一未触发节点的引导选项;
 *  节点全部达成后的段尾停滞,引导改为「收束进入后一段」(仍只是建议)。收尾与换一波共用。 */
function prependStallGuidance(narratorMsgId: string): void {
  if (!game.value) return
  const nextBeatInfo = storylineBeats.value[plotBeat.value + 1]
  const guidance = nodeStallGuidance(
    state.value,
    v2Segment.value?.canon.节点,
    nextBeatInfo ? `${nextBeatInfo.label ? `「${nextBeatInfo.label}」` : ''}${nextBeatInfo.summary}` : null
  )
  if (guidance && options.value.length > 0) {
    options.value = [{ idx: 0, text: guidance }, ...options.value.map((o, i) => ({ ...o, idx: i + 1 }))]
    if (!game.value.optionsByMessage) game.value.optionsByMessage = {}
    game.value.optionsByMessage[narratorMsgId] = JSON.parse(JSON.stringify(options.value))
  }
}

/** 「换一波选项」进行中(按钮转圈,选项/编辑按钮禁点) */
const regeneratingOptions = ref(false)

/**
 * 换一波选项:只重生成选项,不重跑状态合并/摘要/段位推进(收尾已应用过 state_delta,
 * 重跑会二次应用)。加猛提示词 + 高温,要求与上一批明显不同;失败 toast 且保留原选项。
 */
async function regenerateOptions() {
  if (streaming.value || regeneratingOptions.value || !game.value) return
  const narratorMsg = messages.value.at(-1)
  if (!narratorMsg || narratorMsg.role !== 'narrator') return
  regeneratingOptions.value = true
  try {
    const prevList = options.value.map(o => o.text).join('\n')
    const messages2 = buildOptionsPhaseMessages(
      narratorMsg,
      narratorMsg.content,
      `\n本批为「加猛版」:在既有剧情走向内生成更激进、更大胆、更出格的选项——更激烈的冲突与对抗、更越界的挑逗与支配、更冒险的赌注与更接近不可逆的决定;思路要出人意料,可以引入上一批完全没有的方向。仍须贴合当前剧情与人物关系,不写剧情无法成立的内容。\n上一批选项(全部不要重复,也不要换皮重复):\n${prevList}`
    )
    const res = await aiChatJson<TurnStructured>(messages2, { temperature: 0.9 }, {
      onLive: (info) => {
        liveTokens.value = info.tokens
        liveSpeed.value = info.speed
      }
    })
    if (game.value) void addWorkTokensSmart(game.value.workId, res.usage?.totalTokens ?? 0)
    const opts = res.ok
      ? (res.data?.options ?? []).filter(t => typeof t === 'string' && t.trim()).map((t, i) => ({ idx: i, text: String(t) }))
      : []
    if (!opts.length) {
      toast.add({ title: '换一波失败', description: res.ok ? '没有生成出有效选项,已保留原选项' : res.message, color: 'error' })
      return
    }
    options.value = opts
    if (game.value) {
      if (!game.value.optionsByMessage) game.value.optionsByMessage = {}
      game.value.optionsByMessage[narratorMsg.id] = JSON.parse(JSON.stringify(opts))
    }
    prependStallGuidance(narratorMsg.id)
  } catch (e) {
    toast.add({ title: '换一波失败', description: e instanceof Error ? e.message : String(e), color: 'error' })
  } finally {
    regeneratingOptions.value = false
  }
}

/** 收尾失败/选项为空后的重试:旁白已上屏,只补跑选项阶段 */
async function retryOptionsPhase() {
  if (streaming.value || !game.value) return
  const narratorMsg = messages.value.at(-1)
  if (!narratorMsg || narratorMsg.role !== 'narrator') return
  streaming.value = true
  awaitingOptions.value = true
  error.value = null
  failedTurn.value = null
  turnAbort = new AbortController()
  turnUsage.value = null
  liveTokens.value = 0
  liveSpeed.value = 0
  try {
    await runOptionsPhase(narratorMsg, narratorMsg.content)
    // 收尾补跑成功:旁白已在消息尾部,与 sendTurn 同语义闭环落盘(重进/回滚点完整;快照复用省一次克隆)
    await savePointNow(persist() ?? undefined)
  } catch (e) {
    if (e instanceof CancelledError) {
      turnAbort = null
      // 失效安全:玩家停止 = 设备归零(同 sendTurn 取消路径)
      void toyController.stopAll()
      toast.add({ title: '已停止生成', color: 'neutral' })
      return
    }
    failedTurn.value = {}
    error.value = e instanceof Error ? e.message : String(e)
  } finally {
    turnAbort = null
    streaming.value = false
    awaitingOptions.value = false
  }
}

/** 「重试本回合」:叙事失败 → 弹出未获回应的行动重发;收尾失败 → 只补选项阶段 */
function retryFailedTurn() {
  if (streaming.value) return
  const last = messages.value.at(-1)
  if (last?.role === 'narrator') {
    void retryOptionsPhase()
    return
  }
  // 叙事失败(最后一条是未获回应的行动)或首回合失败:弹出后重发(行动文本取快照,快照缺失时取消息本身——如刷新后的中断回合)
  const choice = failedTurn.value?.choice ?? (last?.role === 'user' ? last.content : undefined)
  if (last?.role === 'user') {
    messages.value.pop()
    persist()
  }
  void sendTurn(choice)
}

async function sendTurn(choice?: string) {
  if (streaming.value || !game.value) return
  streaming.value = true
  awaitingOptions.value = false
  error.value = null
  failedTurn.value = null
  turnAbort = new AbortController()
  turnUsage.value = null
  turnCostReport.value = null
  // 开场设定生成的消耗(确认开局前那笔)并入本回合统计,只并入一次
  flushOpeningGenCost()
  streamDisplay.value = ''
  options.value = []
  liveTokens.value = 0
  liveSpeed.value = 0
  liveStartedAt = Date.now()

  // 本回合打字机:叙事速度(游戏内设置弹窗/个人中心)→ 限速/停顿;设备指令到句执行,自动会话回调。
  // 抽成可重入函数:叙事流失败静默重试时重建 parser/打字机并清空半截显示,保证重试从零开始
  let deviceCmdCount = 0
  const startNarrStream = () => {
    deviceCmdCount = 0
    scheduledLen = 0
    segCache = null
    turnTtsTokens.value = 0
    stopLiveTts()
    typewriter?.dispose()
    narrParser = createNarrParser()
    const speedTier = narrSpeedTierOf(narrSpeed.value)
    typewriter = createTypewriter({
      cps: narrSpeed.value,
      pauseScale: speedTier.pauseScale,
      // 配音跟读调度(门永远放行,不阻塞文字):段落一开始上屏就排入播放链——朗读与打字机同步开始,
      // 链内逐段顺序播,文字可跑在朗读前面。流式期间只调度「稳定边界」内的段(闭合引号前的分段
      // 不再随追加变化,跨边界的段落会整体重切);叙事流结束后全文定型,剩余段随上屏逐段调度+预取。
      // 关闭跟读时门直接放行,不产生任何播放
      waitFor: (display, full) => {
        const cfg = voiceConfig.value
        if (!cfg.autoSpeak || !full) return null
        if (segCache?.srcLen !== full.length) {
          segCache = { srcLen: full.length, segs: speechSegmentsOf(full), stable: stableFrontier(full) }
        }
        const horizon = narrReady.value ? full.length : segCache.stable
        let start = 0
        for (const seg of segCache.segs) {
          const end = start + seg.text.length
          if (end > horizon) break // 段跨过稳定边界(流式前沿,分段未定型):流结束后再调度
          if (end > scheduledLen) {
            if (display.length <= start) {
              // 段还未开始显示:叙事流结束后预取,轮到播放时零等待
              if (narrReady.value) ttsPlayer.prefetchTts(seg.text, seg.voice, cfg.speed)
              break
            }
            enqueueLiveSegment(seg, cfg.speed)
            scheduledLen = end
          }
          start = end
        }
        return null
      },
      onDisplay: (t) => {
        streamDisplay.value = t
      },
      onExecute: (cmd) => {
        // 指令分发:dev 单次事件 / wave 调教(AI 门槛+上限钳制)/ stop 停止调教。
        // 多设备:指令 token 带 adapter(插件 id)时路由到对应连接;无则走 active 连接。
        const adapterId = (cmd as { adapter?: string }).adapter
        // 单回合设备指令上限:超出静默忽略(防退化输出刷屏;停止路径永远放行)
        if ((cmd.kind === 'dev' || cmd.kind === 'wave') && ++deviceCmdCount > MAX_DEVICE_CMDS_PER_TURN) {
          console.warn(`[game] 单回合设备指令超过 ${MAX_DEVICE_CMDS_PER_TURN} 条上限,已忽略`)
          return false
        }
        if (cmd.kind === 'wave') {
          return toyController.startWaveForAI(cmd.function, cmd.pattern, cmd.duration, toySettings.value ?? DEFAULT_TOY_SETTINGS, adapterId).then((r) => {
            if (!r.ok) {
              recordRejectedDeviceCmd(`[[wave:${cmd.function}:${cmd.pattern}]]`, r.reason)
              toast.add({ title: '调教指令被拒绝', description: r.reason, color: 'error' })
            }
            return r.ok
          })
        }
        if (cmd.kind === 'stop') {
          toyController.stopWave(cmd.function, adapterId)
          return true
        }
        return toyController.execute({
          ...(adapterId ? { adapter: adapterId } : {}),
          function: cmd.function,
          intensity: cmd.intensity,
          ...(cmd.mode != null ? { mode: cmd.mode } : {}),
          ...(cmd.duration != null && cmd.duration > 0 ? { duration: cmd.duration } : {})
        }, { source: 'ai', settings: toySettings.value ?? DEFAULT_TOY_SETTINGS }).then((r) => {
          if (!r.ok) {
            recordRejectedDeviceCmd(`[[dev:${cmd.function}:${cmd.intensity}]]`, r.reason)
            toast.add({ title: '设备指令被拒绝', description: r.reason, color: 'error' })
          }
          return r.ok
        })
      },
      onAutoStart: () => toyController.beginAutoSession(),
      onAutoEnd: () => toyController.endAutoSession()
    })
    streamDisplay.value = ''
    liveStartedAt = Date.now()
  }
  startNarrStream()

  if (choice) {
    messages.value.push({ id: uuid(), idx: messages.value.length, role: 'user', speaker: playerName.value, content: choice })
  }
  persist()

  try {
    // 技能注册表就绪后再组装 prompt(首回合玩家可能立即点「开始故事」)
    await skillsLoadPromise
    // 首回合且带开局设定:先按起始情节初始化各角色性欲值,再进入叙事
    if (messages.value.length === 0) {
      await seedDesiresByOpening()
    }
    // 设备联动提示词:AI 开关打开且有已启用插件时,叙事提示词注入内联指令语法与能力清单
    // (逐条标注清单声明的强度范围;指令数量由 AI 按情节判断,不设上限)
    // 设置每回合重读:开关可能在上一回合后才被改动(控制条 → 详细配置),旧快照会让联动静默失效
    const settingsNow = toySettings.value = await loadToySettings()
    const enabledBriefs = settingsNow
      ? (await loadAllPluginSpecs())
          .filter(s => isAdapterEnabled(settingsNow, s.descriptor.id))
          .map(s => describePlugin(s, !!toyController.slotOf(s.descriptor.id)))
      : []
    const deviceEnabled = !!settingsNow?.aiEnabled && enabledBriefs.length > 0
    // 静默门控提示:设备已连接但 AI 总开关未开 → 本轮不注入联动,玩家会以为「AI 无视设备」;
    // 指明原因与开启位置,每会话只提示一次
    if (settingsNow && !settingsNow.aiEnabled
      && enabledBriefs.some(s => toyController.slotOf(s.id)?.connected)
      && !toyAiOffHintShown) {
      toyAiOffHintShown = true
      toast.add({
        title: '设备联动未启用',
        description: '玩具已连接,但 AI 设备控制总开关未开启,剧情中 AI 不会操作设备(玩具控制条 → 详细配置中开启)',
        color: 'warning'
      })
    }
    // 上一回合被拒指令反馈:附在设备提示词尾部,让 AI 知道哪条被拒/原因,避免原样重发;读后即清(本回合新产生的留给下回合)
    const rejected = rejectedDeviceCmds.splice(0)
    const deviceFeedback = rejected.length
      ? `\n上一回合被拒绝的设备指令(不要原样重发,按原因修正或放弃):\n${rejected.map(r => `- ${r}`).join('\n')}`
      : ''
    const deviceSpec = deviceEnabled ? narratorDeviceSpec(enabledBriefs) + deviceFeedback : ''
    // 段回注:每 reinjectEvery 回合,取当前段情节 + 水位之后的原文窗口 + 后段走向(有细纲即启用,不依赖开局方式)
    const turnIndex = messages.value.filter(m => m.role === 'narrator').length
    const reinjectPlot = turnIndex > 0 && turnIndex % reinjectEvery.value === 0 && storylineBeats.value.length > 0
      ? buildBeatReinject()
      : undefined
    // 1) 叙事流式(中继 SSE)
    const promptArgs = {
      title: work.value?.title || '未命名小说',
      genre: work.value?.manifest.genre,
      summary: work.value?.manifest.summary,
      playerName: playerName.value,
      playerCard: playerCard.value,
      cards: cards.value,
      state: state.value,
      stageIndex: stageIndex.value,
      history: messages.value,
      choice,
      summaryText: game.value.summary?.text,
      adultMode: adultMode.value,
      activeSkills: activeSkills.value,
      preferScenes: scenePrefs.prefer ?? undefined,
      avoidScenes: scenePrefs.avoid ?? undefined,
      opening: game.value.opening,
      deviceSpec,
      narrLength: narrLength.value,
      entities: work.value?.world.entities,
      conflicts: work.value?.world.conflicts,
      storyline: work.value?.storyline,
      fulltext: work.value?.fulltext,
      v2Segment: v2Segment.value,
      characterArcs: work.value?.world.characterArcs,
      playerArcCharacter: game.value?.characterName,
      overlayMeta: work.value
        ? {
            orientation: work.value.manifest.orientation,
            setting: work.value.manifest.setting,
            heat: work.value.manifest.heat,
            tags: work.value.manifest.tags
          }
        : undefined,
      reinjectPlot
    }
    // 组装一次拿到消息数组与分段:分段仅供消耗统计复用,免得统计时二次全量组装 prompt
    const { prompt, parts: promptParts } = buildTurnPromptWithParts(promptArgs)
    // 1) 叙事流式(中继 SSE)。失败静默重试一次(HTTP 5xx/网络/超时/空输出):
    //    中途失败时流式可能已上屏半截,重试前 startNarrStream 重建从零开始;
    //    402 余额不足/400 参数错误重试必然复现,直接抛出;玩家取消(CancelledError)不重试
    // sessionId 传游戏 id:opencode go 类按对话路由的网关用同一会话命中路由/提示缓存,其他供应商忽略
    const narrOpts = { maxTokens: Math.min(2400, Math.max(800, Math.round(narrLength.value * 2))), temperature: narrTemp.value, sessionId: gameId }
    const tryNarrOnce = async (): Promise<Awaited<ReturnType<typeof aiChat>>> => {
      try {
        return await aiChat(prompt, narrOpts, {
          onDelta: (d) => {
            // 解析器增量识别 [[dev:...]] / [[pause:...]],打字机按序消费(文本限速 + 停顿;指令到句执行)
            const tokens = narrParser?.feed(d) ?? []
            typewriter?.push(tokens)
            // 实时消耗估算(与生成页一致:CJK 感知字符 → token,含速度;用 fullText 不因显示延迟失真)
            const elapsed = Date.now() - liveStartedAt
            const tokensOut = typewriter ? estimateTextTokens(typewriter.fullText) : 0
            liveTokens.value = tokensOut
            liveSpeed.value = elapsed > 0 ? Math.round((tokensOut / elapsed) * 1000) : 0
          }
        }, turnAbort?.signal)
      } catch (e) {
        // 取消(生成取消/页面卸载)向上抛由外层收尾;网络/超时等异常转成失败结果参与重试
        if (e instanceof CancelledError) throw e
        return { ok: false, status: 0, message: (e as Error)?.message ?? String(e) }
      }
    }
    const runNarrative = async (): Promise<{ usage?: RelayedUsage, retryTokens: number, narratorText: string }> => {
      let retryTokens = 0
      for (let attempt = 0; ; attempt++) {
        const narr = await tryNarrOnce()
        if (narr.ok) {
          // 流结束:解析器收尾(丢弃未闭合指令)→ 推送剩余 token。此时正文已完整
          // (typewriter.fullText 即时可读),选项收尾与播放并行,不必等播完再返回。
          const tail = narrParser?.finish() ?? []
          typewriter?.push(tail)
          const text = (typewriter?.fullText ?? streamDisplay.value).trim()
          if (text) return { usage: narr.usage, retryTokens, narratorText: text }
          retryTokens += narr.usage?.totalTokens ?? 0
          if (attempt >= 1) {
            // 已消耗的失败尝试照常入账(throw 会跳过外层入账点)
            if (game.value) void addWorkTokensSmart(game.value.workId, retryTokens)
            throw new Error('AI 未返回剧情内容,请重试')
          }
        } else if (narr.status === 402 || narr.status === 400 || attempt >= 1) {
          if (game.value) void addWorkTokensSmart(game.value.workId, retryTokens)
          throw new Error(narr.message)
        }
        console.warn('[game] 叙事生成失败,静默重试一次:', narr.ok ? '输出为空' : narr.message)
        retryTokens += (narr.ok ? narr.usage?.totalTokens ?? 0 : 0)
        startNarrStream()
      }
    }
    const narrResult = await runNarrative()
    // 正文已完整(叙事流结束):打字机播放中,停止按钮转「快进」
    narrReady.value = true
    // 游玩消耗累计到作品计量(含失败重试已消耗的部分)
    void addWorkTokensSmart(game.value.workId, narrResult.retryTokens + (narrResult.usage?.totalTokens ?? 0))
    // 消耗统计:叙事大项(真实 usage,含重试)+ 输入细项(按字符估算);保留首回合欲望大项
    const narrUsage = narrResult.usage
    const narrTotal = narrResult.retryTokens + (narrUsage?.totalTokens ?? 0)
    const narrDetails: TurnCostPart[] = estimateTurnPromptBreakdown(promptArgs, promptParts).map(d => ({ label: d.label, tokens: d.tokens }))
    if (narrResult.retryTokens > 0) narrDetails.push({ label: '失败重试', tokens: narrResult.retryTokens })
    const prior: TurnCostItem[] = (turnCostReport.value ?? [] as TurnCostItem[]).filter(c => c.stage !== 'narrative')
    turnCostReport.value = [
      ...prior,
      {
        stage: 'narrative',
        label: '叙事生成(正文流式)',
        prompt: narrUsage?.promptTokens ?? 0,
        completion: narrUsage?.completionTokens ?? 0,
        total: narrTotal,
        details: narrDetails
      }
    ]
    const narratorText = narrResult.narratorText
    const narratorMsg = { id: uuid(), idx: messages.value.length, role: 'narrator', speaker: null, content: narratorText }
    // 叙事正文流已结束(完整可得):立即并行发起收尾(选项+状态+摘要),与打字机播放重叠,
    // 播完即可直接显示选项,无需再等收尾。旁白消息推迟到播完再入列(模板按 messages 渲染,
    // 提前入列会与流式文本重复显示);收尾上下文显式补入 narratorText(见 runOptionsPhase)。
    let optionsOk = false
    let optionsErr: unknown = null
    const optionsTask = runOptionsPhase(narratorMsg, narratorText)
      .then(() => { optionsOk = true })
      .catch((e: unknown) => {
        // 收尾失败/被取消:不打断播放;错误播完后统一抛出(取消视为回合完成,可重新生成选项)
        optionsErr = e instanceof CancelledError ? null : e
      })

    // 等打字机播完 + 跟读链收尾(朗读与文字并行,文字先完时此处等音频追上;
    // 「快进/停止」会作废链,此处立即落定)。流结束后在途请求的 abort 监听已随 fetch 拆除,
    // 播放阶段自行监听停止信号:点击「停止」立即冻结播放与朗读;收尾已结算(成功或失败)时
    // 保留剧情正常走后续(失败走错误路径重试),未结算时撤销本回合(行动未获回应)。
    await new Promise<void>((resolve, reject) => {
      const sig = turnAbort?.signal
      const stop = () => {
        sig?.removeEventListener('abort', stop)
        typewriter?.dispose()
        stopLiveTts()
        if (optionsOk || optionsErr) resolve()
        else reject(new CancelledError())
      }
      if (!sig || sig.aborted) return stop()
      sig.addEventListener('abort', stop, { once: true })
      ;(async () => {
        await (typewriter ? typewriter.done() : Promise.resolve())
        await liveChain
        sig?.removeEventListener('abort', stop)
        resolve()
      })()
    })

    // 播放结束:旁白上屏;收尾未就绪时显示选项骨架屏(等待时长已与播放重叠,通常即刻可用)
    narrReady.value = false
    messages.value.push(narratorMsg)
    if (!optionsOk) awaitingOptions.value = true
    await optionsTask
    // 回合闭环落盘:旁白已入列、收尾(状态/摘要/选项/段位)已结算,此刻写盘才是
    // 「叙事 + 结算」对齐的完整快照。收尾器内部落盘已移除(见 runOptionsPhase),统一在这里落。
    // persist 返回的快照直接复用给存档点(同一份深拷贝,省一次全量克隆)。
    const snap = persist()
    if (optionsErr) throw optionsErr
    await savePointNow(snap ?? undefined)
  } catch (e) {
    if (e instanceof CancelledError) {
      // 玩家停止/页面卸载:不当作失败。未获回应的行动弹出撤销,恢复上一决策点选项
      turnAbort = null
      // 失效安全:场景中断 = 设备归零,已下发的持续型指令/调教一并停止
      void toyController.stopAll()
      const last = messages.value.at(-1)
      if (last?.role === 'user') {
        messages.value.pop()
        // v14:消息在独立表,撤销行动须同步截断水位线以上的行,否则重进页面时该行动「复活」
        warnLocalWrite(deleteGameMessagesAfter(gameId, messages.value.at(-1)?.idx ?? -1), '消息截断')
        const prevNarr = [...messages.value].reverse().find(m => m.role === 'narrator')
        options.value = prevNarr ? (game.value?.optionsByMessage?.[prevNarr.id] ?? []) : []
        streamDisplay.value = ''
      }
      toast.add({ title: '已停止生成', color: 'neutral' })
      persist()
      return
    }
    failedTurn.value = { choice }
    error.value = e instanceof Error ? e.message : String(e)
    // 叙事已上屏而收尾失败:保留剧情,重试只补选项
    typewriter?.flush()
  } finally {
    // 回合结束:清理打字机,自动会话兜底收尾(解锁手动面板)
    turnAbort = null
    narrReady.value = false
    typewriter?.dispose()
    typewriter = null
    narrParser = null
    toyController.endAutoSession()
    streaming.value = false
    awaitingOptions.value = false
  }
}

function pickOption(text: string) {
  input.value = ''
  void sendTurn(text)
}

function sendInput() {
  const v = input.value.trim()
  if (!v) {
    toast.add({ title: '请输入行动内容', color: 'warning' })
    return
  }
  input.value = ''
  void sendTurn(v)
}

/** 触屏设备判定(业界通行方案:桌面回车=发送/Shift+回车=换行;手机平板回车=换行,发送靠按钮——
 *  微信/Telegram/ChatGPT 移动端同款;虚拟键盘按「换行」却发出消息是聊天应用最大吐槽点) */
const isCoarsePointer = typeof window !== 'undefined' && !!window.matchMedia?.('(pointer: coarse)').matches

/** 自由输入框回车发送(输入法选词的合成回车不触发);Shift+Enter 换行;触屏设备回车一律换行 */
function onFreeInputKeyDown(e: KeyboardEvent): void {
  if (e.key === 'Enter') {
    if (e.isComposing || e.shiftKey || isCoarsePointer) return
    e.preventDefault()
    sendInput()
  }
}

/** 全屏输入模态框开关 */
const fullscreenInputOpen = ref(false)

// 全屏输入模态框关闭后自动回到行动抽屉(发送场景除外:回合开始时抽屉本就该收起)
watch(fullscreenInputOpen, (open) => {
  if (!open && !streaming.value) optionsDrawerOpen.value = true
})

/** 全屏模式发送:关闭模态框并走统一发送链 */
function sendFromFullscreen(): void {
  if (!input.value.trim()) return
  fullscreenInputOpen.value = false
  sendInput()
}

// ---- 选项编辑:点编辑图标把该选项变成可编辑输入框,确认后作为行动发送 ----

/** 正在编辑的选项 idx(null = 无编辑态)与其草稿 */
const editingOption = ref<number | null>(null)
const editingText = ref('')

function startEditOption(idx: number, text: string): void {
  editingOption.value = idx
  editingText.value = text
}

function cancelEditOption(): void {
  editingOption.value = null
  editingText.value = ''
}

function sendEditedOption(): void {
  const v = editingText.value.trim()
  if (!v) return
  cancelEditOption()
  input.value = ''
  void sendTurn(v)
}

/** 编辑框回车发送(输入法选词的合成回车不触发);Shift+Enter 换行;触屏设备回车一律换行;Esc 取消由模板绑定 */
function onEditKeyDown(e: KeyboardEvent): void {
  if (e.key === 'Enter') {
    if (e.isComposing || e.shiftKey || isCoarsePointer) return
    e.preventDefault()
    sendEditedOption()
  } else if (e.key === 'Escape') {
    e.preventDefault()
    cancelEditOption()
  }
}

/** 行动选项抽屉(底部滑出;回合完整结束后自动展开,回合开始/进行中一律收起) */
const optionsDrawerOpen = ref(false)

// 选项刷新(新回合/换一波/回滚重建)时退出编辑态,避免 idx 撞上新一轮选项误入编辑模式。
// 抽屉展开时机 = 回合完整结束(streaming=false)且选项就绪:选项收尾与打字机播放并行,
// 选项先到也不能抢跑——文本还在播放就弹抽屉会打断阅读,并盖住底部「快进」按钮。
watch(options, (list) => {
  cancelEditOption()
  if (!streaming.value) optionsDrawerOpen.value = list.length > 0
})

// 回合开始生成时收起抽屉;回合完整结束(打字机播完 + 收尾结算)后按选项就绪情况展开
watch(streaming, (on) => {
  optionsDrawerOpen.value = !on && options.value.length > 0
})

// 点击抽屉外部自动收起(:modal="false" 不拦截外部交互,自行监听;抽屉内部与「开始行动」触发按钮除外)
function onDocPointerDown(e: PointerEvent): void {
  const target = e.target as Element | null
  if (!target) return
  if (target.closest('[data-options-drawer]') || target.closest('[data-options-drawer-trigger]')) return
  optionsDrawerOpen.value = false
}

watch(optionsDrawerOpen, (open) => {
  if (typeof document === 'undefined') return
  if (open) document.addEventListener('pointerdown', onDocPointerDown)
  else document.removeEventListener('pointerdown', onDocPointerDown)
})
onUnmounted(() => {
  if (typeof document !== 'undefined') document.removeEventListener('pointerdown', onDocPointerDown)
})

// ---- 回滚(纯本地:存盘点恢复) ----

interface RollbackMenuState { x: number, y: number, msgId: string }

const rollbackMenu = ref<RollbackMenuState | null>(null)

async function openRollbackMenu(e: MouseEvent, msg: LocalGame['messages'][number]) {
  // 生成/播放中同样允许打开:确认弹窗会先要求「放弃当前生成」再回滚(见 rollbackAction)
  if (msg.role !== 'user') return
  const points = await listGamePoints(gameId)
  if (!points.some(p => p.idx < msg.idx)) return
  rollbackMenu.value = {
    x: Math.min(e.clientX, window.innerWidth - 240),
    y: Math.min(e.clientY, window.innerHeight - 96),
    msgId: msg.id
  }
}

/** 生成中回滚确认弹窗:先放弃当前生成(打字机播放/收尾期间点历史行动)再回滚 */
const rollbackAbortOpen = ref(false)
let rollbackAbortMsgId = ''

async function rollbackAction() {
  const menu = rollbackMenu.value
  if (!menu) return
  const msg = messages.value.find(m => m.id === menu.msgId)
  rollbackMenu.value = null
  if (!msg || msg.role !== 'user') return
  if (streaming.value) {
    rollbackAbortMsgId = msg.id
    rollbackAbortOpen.value = true
    return
  }
  await rollbackToMessage(msg)
}

/** 确认放弃当前生成:中止回合(与停止按钮同路径),等回合收尾完全落定后执行回滚
 *  (不等落定会与 sendTurn 的 catch 清理竞态:撤销行动/恢复选项可能发生在截断之后) */
async function confirmRollbackAbort() {
  const msgId = rollbackAbortMsgId
  rollbackAbortOpen.value = false
  rollbackAbortMsgId = ''
  if (!msgId) return
  turnAbort?.abort()
  if (streaming.value) {
    await new Promise<void>((resolve) => {
      const un = watch(streaming, (v) => {
        if (!v) {
          un()
          resolve()
        }
      })
    })
  }
  const msg = messages.value.find(m => m.id === msgId)
  if (msg) await rollbackToMessage(msg)
}

async function rollbackToMessage(msg: LocalGame['messages'][number]) {
  const points = await listGamePoints(gameId)
  const target = points.find(p => p.idx < msg.idx)
  if (!target) return

  // v14:消息本体在 game-messages 表,按存档点水位线截断(旧档点无快照,所需消息 ⊆ 当前表)
  messages.value = JSON.parse(JSON.stringify(rowsUpTo(target.idx)))
  await deleteGameMessagesAfter(gameId, target.idx)
  state.value = ensureDesires(JSON.parse(JSON.stringify(target.state)), cards.value)
  // 回滚后按存档点恢复段定位(新存档读 currentBeat,旧存档点回退解析旧 currentChapter 字符串)
  plotBeat.value = (typeof (target as { currentBeat?: number | null }).currentBeat === 'number'
    && (target as { currentBeat?: number | null }).currentBeat! >= 0)
    ? (target as { currentBeat: number }).currentBeat
    : (beatFromLegacyLabel((target as { currentChapter?: string | null }).currentChapter) ?? 0)
  // 回注水位随存档点回滚(旧存档点无此字段 → 按回滚后段位重算):不回滚的话水位超前于已回退的剧情,
  // 回注窗口会跳过回滚后需要重新演绎的原文
  if (game.value) {
    game.value.reinject = (target.reinject && target.reinject.beat === plotBeat.value)
      ? { ...target.reinject }
      : freshReinjectWatermark()
  }
  // 剧情摘要随存档点一并回滚(旧存档点无 summary 字段 → 置空):不回滚的话摘要仍指向回滚点之后的剧情,
  // 【剧情回顾】超前于已回退的历史,会污染回滚后继续玩的叙事上下文
  if (game.value) game.value.summary = target.summary ?? null
  streamDisplay.value = ''
  typewriter?.dispose()
  typewriter = null
  narrParser = null
  options.value = []
  turnUsage.value = null
  error.value = null
  if (game.value) {
    if (!game.value.optionsByMessage) game.value.optionsByMessage = {}
    // 重建选项表,丢弃已回滚掉的消息对应的选项(避免动态 delete)
    const kept: Record<string, { idx: number, text: string }[]> = {}
    for (const [k, v] of Object.entries(game.value.optionsByMessage)) {
      if (messages.value.some(m => m.id === k)) kept[k] = v
    }
    game.value.optionsByMessage = kept
  }
  // 回填恢复点最后一条旁白挂载的选项:回滚后可直接继续选择,不必只能自由输入
  const restoredNarr = [...messages.value].reverse().find(m => m.role === 'narrator')
  options.value = restoredNarr ? (game.value?.optionsByMessage?.[restoredNarr.id] ?? []) : []
  // 回滚的行动是自定义输入(不在这步的选项里)时,把原文回填输入框,方便修改后重发;
  // 选项点击的行动不回填(选项已原样恢复,重选即可)
  if (msg.content.trim() && !options.value.some(o => o.text === msg.content)) {
    input.value = msg.content
  }
  // 回滚到开局(历史清空)时重建首回合的段首原文窗口:beatText 已在首回合后瘦身,
  // 不重建的话重演首回合只剩细纲摘要,丢失【段首原文】锚点
  if (messages.value.length === 0) rebuildOpeningWindow()
  persistedMsgCount = messages.value.length
  if (game.value) game.value.msgCount = messages.value.length
  persist()
  await pruneGamePoints(gameId, msg.idx)
  await savePointNow()
}

/** 重建开局 beatText 窗口(v2 取段正文;v1 按 storyline startChar 从全文切),供回滚到开局后重演首回合 */
function rebuildOpeningWindow() {
  const g = game.value
  const w = work.value
  if (!g?.opening || g.opening.beatIndex == null) return
  const bi = g.opening.beatIndex
  const wf = w?.fulltext ?? ''
  const seg = w?.segments?.[bi]
  const beat = w?.storyline?.[bi]
  if (seg?.canon.text) {
    g.opening.beatText = seg.canon.text.slice(0, 2500)
  } else if (wf && beat) {
    const start = beat.startChar ?? 0
    g.opening.beatText = wf.slice(start, start + 2500)
  } else {
    return
  }
  const prev = w?.storyline?.[bi - 1]
  const next = w?.storyline?.[bi + 1]
  g.opening.prevBeat = prev?.startChar != null
    ? { title: prev.label ?? undefined, text: wf.slice(prev.startChar, prev.startChar + 600) }
    : undefined
  g.opening.nextBeat = next?.startChar != null
    ? { title: next.label ?? undefined, text: wf.slice(next.startChar, next.startChar + 600) }
    : undefined
}

/** 当前消息表对应内存数组的浅拷(≤ waterline idx 的全部消息) */
function rowsUpTo(waterline: number): LocalGame['messages'] {
  return messages.value.filter(m => m.idx <= waterline)
}

// 新内容自动滚到底部:deep 监听(push 只改数组内容,浅监听不触发);打字机每 token 都触发,
// 节流到 150ms + 尾随补滚一次,避免 smooth 动画被连续重置(滚动抖动/CPU 浪费)
let autoScrollTimer: ReturnType<typeof setTimeout> | null = null
let lastAutoScrollAt = 0
watch([messages, streamDisplay], async () => {
  const now = Date.now()
  if (now - lastAutoScrollAt >= 150) {
    lastAutoScrollAt = now
    await nextTick()
    chatRef.value?.scrollTo({ top: chatRef.value.scrollHeight, behavior: 'smooth' })
  } else if (!autoScrollTimer) {
    autoScrollTimer = setTimeout(() => {
      autoScrollTimer = null
      lastAutoScrollAt = Date.now()
      chatRef.value?.scrollTo({ top: chatRef.value.scrollHeight, behavior: 'smooth' })
    }, 150)
  }
}, { deep: true })
</script>

<template>
  <div
    v-if="loadError"
    class="flex min-h-dvh items-center justify-center px-4"
  >
    <!-- 旧版章节开局存档已失效:只提示,不渲染游戏主体 -->
    <div class="w-full max-w-md">
      <UAlert
        color="error"
        variant="soft"
        icon="i-lucide-triangle-alert"
        :title="loadError"
      />
      <div class="mt-4 flex justify-center gap-3">
        <UButton
          label="返回书架"
          icon="i-lucide-arrow-left"
          color="neutral"
          variant="outline"
          to="/works"
        />
      </div>
    </div>
  </div>
  <div
    v-else
    class="flex h-full flex-col overscroll-y-none px-4"
  >
    <div class="mx-auto flex w-full max-w-4xl flex-1 flex-col overflow-hidden">
      <!-- 顶栏(固定置顶):标题行 + 地点/时间等状态排 -->
      <div class="shrink-0 space-y-4 pt-4">
        <div class="flex flex-wrap items-center justify-between gap-3">
          <div class="min-w-0">
            <h1 class="truncate text-xl font-semibold">
              {{ work?.title || '故事' }}
            </h1>
            <p class="text-xs text-neutral-500">
              你是「{{ playerName }}」{{ started ? ` · ${currentBeatLabel}` : '' }}
              <span
                v-if="game?.syncStatus === 'dirty'"
                class="ml-1 text-amber-500"
              >· 未同步</span>
              <span
                v-else-if="game?.syncStatus === 'synced'"
                class="ml-1 text-emerald-500"
              >· 已同步</span>
            </p>
          </div>
          <div class="flex items-center gap-2">
            <UButton
              label="统计"
              icon="i-lucide-chart-pie"
              color="neutral"
              variant="outline"
              size="sm"
              title="查看本回合 token 消耗构成"
              @click="costModalOpen = true"
            />
            <UButton
              label="技能"
              icon="i-lucide-wand-2"
              color="neutral"
              variant="outline"
              size="sm"
              @click="openSkillManager"
            />
            <UButton
              label="配音"
              icon="i-lucide-audio-lines"
              color="neutral"
              variant="outline"
              size="sm"
              @click="openVoiceSettings"
            />
            <UButton
              label="设置"
              icon="i-lucide-settings"
              color="neutral"
              variant="outline"
              size="sm"
              @click="settingsOpen = true"
            />
            <!-- 外部设备连接入口:顶栏按钮 + 弹出菜单(与顶栏按钮同款外观) -->
            <ToyControlStrip />
            <UButton
              label="返回书架"
              icon="i-lucide-arrow-left"
              color="neutral"
              variant="outline"
              size="sm"
              :to="'/works'"
            />
          </div>
        </div>

        <UAlert
          v-if="loadError"
          color="error"
          variant="soft"
          :title="loadError"
        />

        <!-- 公开状态面板(地点/时间等,可折叠) -->
        <div class="rounded-lg border border-neutral-200 dark:border-neutral-800">
          <button
            type="button"
            class="flex w-full items-center justify-between px-3 py-2 text-xs font-semibold text-neutral-500 transition hover:text-neutral-700 dark:text-neutral-400 dark:hover:text-neutral-200"
            @click="statsOpen = !statsOpen"
          >
            <span class="flex items-center gap-1.5">
              <UIcon
                name="i-lucide-gauge"
                class="size-3.5"
              />
              当前状态
            </span>
            <UIcon
              :name="statsOpen ? 'i-lucide-chevron-up' : 'i-lucide-chevron-down'"
              class="size-4"
            />
          </button>
          <div
            v-show="statsOpen"
            class="grid grid-cols-2 gap-2 border-t border-neutral-200 px-3 py-3 text-xs sm:grid-cols-6 dark:border-neutral-800"
          >
            <div class="rounded-lg bg-neutral-100 px-3 py-2 dark:bg-neutral-800">
              <p class="text-neutral-500">
                地点
              </p>
              <p class="truncate font-semibold">
                {{ state.location || '未知' }}
              </p>
            </div>
            <div class="rounded-lg bg-neutral-100 px-3 py-2 dark:bg-neutral-800">
              <p class="text-neutral-500">
                时间
              </p>
              <p class="truncate font-semibold">
                {{ state.time || '—' }}
              </p>
            </div>
            <div class="rounded-lg bg-neutral-100 px-3 py-2 dark:bg-neutral-800">
              <p class="text-neutral-500">
                心情
              </p>
              <p class="truncate font-semibold">
                {{ state.mood || '—' }}
              </p>
            </div>
            <div
              class="cursor-pointer rounded-lg bg-neutral-100 px-3 py-2 dark:bg-neutral-800"
              title="点击查看详情并调节"
              @click="openStatModal('relations')"
            >
              <p class="text-neutral-500">
                关系
              </p>
              <p class="truncate tabular-nums">
                {{ relationBrief }}
              </p>
            </div>
            <div
              class="cursor-pointer rounded-lg bg-neutral-100 px-3 py-2 dark:bg-neutral-800"
              title="点击查看各角色当前状态"
              @click="openStatModal('desires')"
            >
              <p class="text-neutral-500">
                性欲
              </p>
              <p class="truncate tabular-nums">
                {{ desireBrief }}
              </p>
            </div>
            <div
              class="cursor-pointer rounded-lg bg-neutral-100 px-3 py-2 dark:bg-neutral-800"
              title="点击查看/编辑各角色当前状态"
              @click="openCharStateModal"
            >
              <p class="text-neutral-500">
                角色状态
              </p>
              <p class="truncate">
                {{ charStateBriefText }}
              </p>
            </div>
          </div>
        </div>
      </div>

      <!-- 关系/性欲:查看详情与手动调节 -->
      <UModal
        :open="statModalOpen"
        :ui="{ content: 'sm:max-w-md!' }"
        @update:open="statModalOpen = $event"
      >
        <template #title>
          {{ statTitle }}
        </template>
        <template #body>
          <div class="flex flex-col gap-4">
            <p class="text-xs text-neutral-500">
              拖动滑块调节数值,保存时需要二次确认;修改可能影响剧情走向
            </p>
            <div
              v-for="name in statRoles"
              :key="name"
              class="flex flex-col gap-1"
            >
              <div class="flex items-center justify-between text-xs">
                <span class="font-medium">{{ name }}</span>
                <span class="tabular-nums text-neutral-500">{{ statDraft[name] ?? 0 }}</span>
              </div>
              <USlider
                v-model="statDraft[name]"
                :min="statKind === 'relations' ? -100 : 0"
                :max="100"
                :step="1"
                size="sm"
                tooltip
              />
            </div>
            <p
              v-if="statRoles.length === 0"
              class="text-xs text-neutral-400"
            >
              暂无角色数据
            </p>
          </div>
          <div class="mt-4 flex justify-end gap-2">
            <UButton
              label="取消"
              color="neutral"
              variant="outline"
              size="sm"
              @click="statModalOpen = false"
            />
            <UButton
              label="确定变更"
              color="primary"
              size="sm"
              @click="submitDraft"
            />
          </div>
        </template>
      </UModal>

      <!-- 角色动态状态:查看/手动编辑 + 时间线入口 -->
      <UModal
        :open="charStateModalOpen"
        :ui="{ content: 'sm:max-w-lg!' }"
        @update:open="charStateModalOpen = $event"
      >
        <template #title>
          角色状态
        </template>
        <template #body>
          <div class="flex flex-col gap-4">
            <p class="text-xs text-neutral-500">
              状态/位置/情绪随剧情由 AI 自动更新,也可手动修改(留空清除);修改立即生效并影响后续剧情。点「时间线」可查看该角色的章节差异与变化履历。
            </p>
            <div
              v-for="name in statRoles"
              :key="name"
              class="flex flex-col gap-2 rounded-lg border border-neutral-200 p-3 dark:border-neutral-700"
            >
              <div class="flex items-center justify-between">
                <span class="text-sm font-semibold">{{ name }}</span>
                <UButton
                  label="时间线"
                  color="neutral"
                  variant="ghost"
                  size="xs"
                  @click="openTimeline(name)"
                />
              </div>
              <div class="grid grid-cols-1 gap-2 sm:grid-cols-3">
                <div class="flex flex-col gap-1">
                  <span class="text-xs text-neutral-500">状态</span>
                  <UInput
                    v-model="charDraft[name]!.status"
                    size="sm"
                    placeholder="当前处境"
                  />
                </div>
                <div class="flex flex-col gap-1">
                  <span class="text-xs text-neutral-500">位置</span>
                  <UInput
                    v-model="charDraft[name]!.location"
                    size="sm"
                    placeholder="当前位置"
                  />
                </div>
                <div class="flex flex-col gap-1">
                  <span class="text-xs text-neutral-500">情绪</span>
                  <UInput
                    v-model="charDraft[name]!.mood"
                    size="sm"
                    placeholder="当前情绪"
                  />
                </div>
              </div>
              <USwitch
                v-model="charDraft[name]!.dead"
                label="已身亡"
                size="sm"
              />
            </div>
            <p
              v-if="statRoles.length === 0"
              class="text-xs text-neutral-400"
            >
              暂无角色数据
            </p>
            <div class="flex justify-end gap-2">
              <UButton
                label="取消"
                color="neutral"
                variant="outline"
                size="sm"
                @click="charStateModalOpen = false"
              />
              <UButton
                label="保存"
                color="primary"
                size="sm"
                @click="applyCharDraft"
              />
            </div>
          </div>
        </template>
      </UModal>

      <!-- 章节时间线:章节变体(原著提取)+ 互动变化履历 -->
      <UModal
        :open="timelineOpen"
        :ui="{ content: 'sm:max-w-md!' }"
        @update:open="!$event && closeTimeline()"
      >
        <template #title>
          {{ timelineTitle }} · 状态时间线
        </template>
        <template #body>
          <div class="flex flex-col gap-3">
            <div
              v-for="(e, i) in timelineEntries"
              :key="i"
              class="flex gap-3"
            >
              <div class="w-24 shrink-0 pt-0.5 text-right text-xs text-neutral-500">
                {{ e.label }}
              </div>
              <div class="min-w-0 flex-1 border-l-2 border-primary-500/40 pl-3 text-sm">
                {{ e.text }}
              </div>
            </div>
            <p
              v-if="timelineEntries.length === 0"
              class="text-xs text-neutral-400"
            >
              暂无记录。生成世界观时未提取到该角色的章节差异;游玩中的状态变化会出现在这里。
            </p>
          </div>
        </template>
      </UModal>

      <UModal
        :open="confirmOpen"
        @update:open="confirmOpen = $event"
      >
        <template #title>
          确认修改
        </template>
        <template #body>
          <div class="flex flex-col gap-2 text-sm">
            <template v-if="pendingChanges.length === 1 && singleChange">
              <p>
                确认修改「{{ singleChange.name }}」的{{ statFieldName }}为 {{ singleChange.next }} 么?
              </p>
            </template>
            <template v-else>
              <p>
                确认修改以下数值么?
              </p>
              <ul class="space-y-1 text-xs text-neutral-500">
                <li
                  v-for="c in pendingChanges"
                  :key="c.name"
                >
                  · {{ c.name }} {{ statFieldName }}: {{ c.old }} → {{ c.next }}
                </li>
              </ul>
            </template>
            <p class="text-xs text-amber-600 dark:text-amber-400">
              可能影响剧情走向
            </p>
          </div>
          <div class="mt-4 flex justify-end gap-2">
            <UButton
              label="取消变更"
              color="neutral"
              variant="outline"
              size="sm"
              @click="confirmOpen = false"
            />
            <UButton
              label="确定变更"
              color="primary"
              size="sm"
              @click="confirmChanges"
            />
          </div>
        </template>
      </UModal>

      <!-- 技能管理:启用/禁用已安装技能(切换后下一回合生效) -->
      <UModal
        :open="skillModalOpen"
        :ui="{ content: 'sm:max-w-lg!' }"
        @update:open="skillModalOpen = $event"
      >
        <template #title>
          <span class="flex items-center gap-2">
            技能管理
            <UBadge
              color="primary"
              variant="soft"
              size="sm"
            >{{ enabledSkillKeys.filter(k => installedSkills.some(s => s.key === k)).length }} 个已启用</UBadge>
          </span>
        </template>
        <template #body>
          <div class="flex flex-col gap-3">
            <p class="text-xs text-neutral-500">
              开启的技能会按玩法指引在剧情中展开(注入叙事提示词),切换后下一回合生效
            </p>
            <div
              v-if="skillsLoading"
              class="flex items-center justify-center gap-2 py-6 text-sm text-neutral-400"
            >
              <UIcon
                name="i-lucide-loader-circle"
                class="size-4 animate-spin"
              />
              加载中…
            </div>
            <p
              v-else-if="installedSkills.length === 0"
              class="py-6 text-center text-sm text-neutral-400"
            >
              还没有已安装的技能,请到「个人中心 → 技能商城」下载
            </p>
            <div
              v-else
              class="flex flex-col gap-2"
            >
              <div
                v-for="s in installedSkills"
                :key="s.key"
                class="flex items-start justify-between gap-3 rounded-xl border border-neutral-200 px-3 py-2.5 dark:border-neutral-700"
              >
                <div class="min-w-0">
                  <p class="text-sm font-medium">
                    {{ s.name }}
                  </p>
                  <p class="line-clamp-2 text-xs text-neutral-500">
                    {{ s.desc }}
                  </p>
                </div>
                <USwitch
                  :model-value="enabledSkillKeys.includes(s.key)"
                  size="sm"
                  class="shrink-0"
                  @update:model-value="v => toggleSkill(s.key, !!v)"
                />
              </div>
            </div>
          </div>
        </template>
      </UModal>

      <!-- 游戏内设置:个人中心「模型设置」成人模式往下的游玩偏好项,改动即时保存/新回合生效 -->
      <UModal
        :open="settingsOpen"
        :ui="{ content: 'sm:max-w-lg!' }"
        @update:open="settingsOpen = $event"
      >
        <template #title>
          游戏设置
        </template>
        <template #body>
          <div class="flex max-h-[65vh] flex-col gap-5 overflow-y-auto pr-1">
            <!-- 成人模式 -->
            <div class="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
              <div>
                <p class="text-sm font-semibold">
                  成人模式
                </p>
                <p class="text-xs text-neutral-500">
                  开启后,游玩时成人内容出现频率大幅上升,并明显偏向训诫、BDSM、打屁股、捆绑、强制等亚文化题材;默认关闭,对所有游戏生效
                </p>
              </div>
              <USwitch v-model="adultMode" />
            </div>

            <!-- 叙事温度 -->
            <div class="flex flex-col gap-2">
              <p class="text-sm font-semibold">
                叙事温度
              </p>
              <p class="text-xs text-neutral-500">
                控制回合正文的随机性与文风多样性,滑动即时保存,新回合生效;选项生成与状态结算同样随此温度变化
              </p>
              <div class="flex items-center gap-4">
                <USlider
                  v-model="narrTemp"
                  :min="NARR_TEMP_MIN"
                  :max="NARR_TEMP_MAX"
                  :step="NARR_TEMP_STEP"
                  class="flex-1"
                />
                <span class="w-12 shrink-0 text-right font-mono text-sm text-neutral-700 dark:text-neutral-300">{{ narrTemp.toFixed(1) }}</span>
              </div>
            </div>

            <!-- 叙事速度 -->
            <div class="flex flex-col gap-2">
              <p class="text-sm font-semibold">
                叙事速度
              </p>
              <p class="text-xs text-neutral-500">
                控制回合正文流式显示的快慢与停顿节奏(打字机效果),新回合生效;点击流式正文可立即显示全文
              </p>
              <div class="flex flex-wrap items-center gap-2">
                <UButton
                  v-for="t in NARR_SPEED_TIERS"
                  :key="t.cps"
                  size="sm"
                  variant="soft"
                  :color="narrSpeed === t.cps ? 'primary' : 'neutral'"
                  @click="pickNarrSpeed(t.cps)"
                >
                  {{ t.label }}
                </UButton>
                <span class="text-xs text-neutral-500">
                  当前 {{ narrSpeed }} 字符/秒
                </span>
              </div>
              <div class="flex items-center gap-2">
                <UInput
                  v-model="narrSpeedCustom"
                  type="number"
                  :min="1"
                  :max="200"
                  size="sm"
                  class="w-28"
                  placeholder="自定义"
                  @keyup.enter="applyNarrSpeedCustom"
                />
                <UButton
                  size="sm"
                  variant="soft"
                  @click="applyNarrSpeedCustom"
                >
                  自定义字/秒
                </UButton>
                <span class="text-xs text-neutral-500">
                  1~200,回车或点击应用
                </span>
              </div>
            </div>

            <!-- 每回合生成字数 -->
            <div class="flex flex-col gap-2">
              <p class="text-sm font-semibold">
                每回合生成字数
              </p>
              <p class="text-xs text-neutral-500">
                控制每回合 AI 生成的剧情正文篇幅,滑动即时保存,新回合生效;选项与状态结算不受影响
              </p>
              <div class="flex items-center gap-4">
                <USlider
                  v-model="narrLength"
                  :min="NARR_LENGTH_MIN"
                  :max="NARR_LENGTH_MAX"
                  :step="NARR_LENGTH_STEP"
                  class="flex-1"
                />
                <span class="w-16 shrink-0 text-right font-mono text-sm text-neutral-700 dark:text-neutral-300">{{ narrLength }} 字</span>
              </div>
            </div>

            <!-- 防跑偏频率(段回注间隔):定期把当前段落未演绎到的原著原文重新注入,防止剧情越写越偏 -->
            <div class="flex flex-col gap-2">
              <p class="text-sm font-semibold">
                防跑偏频率
              </p>
              <p class="text-xs text-neutral-500">
                AI 会越写越偏离原著。设置每隔几个回合把当前段落的原著原文重新对照一次,把剧情拉回正轨;数字越小越贴原文、消耗略增,默认 8 回合,新回合生效
              </p>
              <div class="flex items-center gap-4">
                <USlider
                  v-model="reinjectEvery"
                  :min="REINJECT_INTERVAL_MIN"
                  :max="REINJECT_INTERVAL_MAX"
                  :step="1"
                  class="flex-1"
                />
                <span class="w-20 shrink-0 text-right font-mono text-sm text-neutral-700 dark:text-neutral-300">每 {{ reinjectEvery }} 回合</span>
              </div>
            </div>

            <!-- 游玩偏好场景 -->
            <div class="flex flex-col gap-2">
              <p class="text-sm font-semibold">
                游玩偏好场景
              </p>
              <p class="text-xs text-neutral-500">
                自定义叙事提示词:「偏好场景」适度增加相关内容,「避免场景」尽量不出现;优先级低于系统规则,保存后新回合生效
              </p>
              <UTextarea
                v-model="scenePrefs.prefer"
                :rows="2"
                autoresize
                placeholder="偏好场景,可填写多个,用逗号分隔,留空不生效"
                class="w-full"
              />
              <UTextarea
                v-model="scenePrefs.avoid"
                :rows="2"
                autoresize
                placeholder="避免出现的场景,可填写多个,用逗号分隔,留空不生效"
                class="w-full"
              />
              <div class="flex items-center gap-3">
                <UButton
                  color="primary"
                  size="sm"
                  icon="i-lucide-save"
                  @click="submitScenePrefs"
                >
                  保存偏好
                </UButton>
                <p
                  v-if="sceneMsg"
                  class="text-xs"
                  :class="sceneMsg.kind === 'ok' ? 'text-emerald-600 dark:text-emerald-400' : 'text-red-500'"
                >
                  {{ sceneMsg.text }}
                </p>
              </div>
            </div>
          </div>
        </template>
      </UModal>

      <!-- 配音设置:旁白音色/语速 + 逐角色音色(本浏览器 IndexedDB;即时保存) -->
      <VoiceSettingsModal
        v-model:open="voiceModalOpen"
        :scope-id="game?.workId ?? ''"
        :characters="voiceCharacters"
        @saved="onVoiceConfigSaved"
      />

      <!-- 本回合 token 消耗统计:点击顶部「本回合 N tokens」打开;阶段真实占比 + 叙事输入构成(估算) -->
      <UModal
        :open="costModalOpen"
        :ui="{ content: 'sm:max-w-md!' }"
        @update:open="costModalOpen = $event"
      >
        <template #title>
          本回合 token 消耗
        </template>
        <template #body>
          <div
            v-if="turnCostReport"
            class="flex flex-col gap-5"
          >
            <!-- 阶段消耗:各阶段真实 usage 占比 -->
            <div class="flex flex-col gap-2">
              <p class="text-sm font-semibold">
                阶段消耗
              </p>
              <div class="flex items-center gap-4">
                <div
                  class="relative h-28 w-28 shrink-0 rounded-full"
                  :style="{ background: costStageGradient }"
                >
                  <div class="absolute inset-3 flex flex-col items-center justify-center rounded-full bg-white dark:bg-neutral-900">
                    <span class="text-sm font-semibold tabular-nums">{{ costGrandTotal.toLocaleString() }}</span>
                    <span class="text-[10px] text-neutral-500">tokens</span>
                  </div>
                </div>
                <div class="flex min-w-0 flex-1 flex-col gap-1.5">
                  <div
                    v-for="(c, i) in costStageRows"
                    :key="c.label"
                    class="flex items-center gap-2 text-xs"
                  >
                    <span
                      class="h-2.5 w-2.5 shrink-0 rounded-full"
                      :style="{ background: PIE_COLORS[i % PIE_COLORS.length] }"
                    />
                    <span class="min-w-0 flex-1 truncate text-neutral-600 dark:text-neutral-300">{{ c.label }}</span>
                    <span class="shrink-0 tabular-nums text-neutral-500">{{ c.value.toLocaleString() }} · {{ costPct(c.value, costStageTotal) }}%</span>
                  </div>
                </div>
              </div>
            </div>

            <!-- 输入构成:叙事 prompt 细项(估算)+ 正文输出;回答「为什么几百字对话上万 token」 -->
            <div
              v-if="costInputRows.length > 1"
              class="flex flex-col gap-2"
            >
              <p class="text-sm font-semibold">
                输入构成(估算)
              </p>
              <div class="flex items-center gap-4">
                <div
                  class="relative h-28 w-28 shrink-0 rounded-full"
                  :style="{ background: costInputGradient }"
                >
                  <div class="absolute inset-3 flex flex-col items-center justify-center rounded-full bg-white dark:bg-neutral-900">
                    <span class="text-sm font-semibold tabular-nums">{{ costInputTotal.toLocaleString() }}</span>
                    <span class="text-[10px] text-neutral-500">tokens</span>
                  </div>
                </div>
                <div class="flex min-w-0 flex-1 flex-col gap-1.5">
                  <div
                    v-for="(r, i) in costInputRows"
                    :key="r.label"
                    class="flex items-center gap-2 text-xs"
                  >
                    <span
                      class="h-2.5 w-2.5 shrink-0 rounded-full"
                      :style="{ background: PIE_COLORS[i % PIE_COLORS.length] }"
                    />
                    <span class="min-w-0 flex-1 truncate text-neutral-600 dark:text-neutral-300">{{ r.label }}</span>
                    <span class="shrink-0 tabular-nums text-neutral-500">{{ r.value.toLocaleString() }} · {{ costPct(r.value, costInputTotal) }}%</span>
                  </div>
                </div>
              </div>
            </div>
          </div>
          <p
            v-else
            class="py-4 text-center text-sm text-neutral-400"
          >
            本回合无消耗记录
          </p>
        </template>
      </UModal>

      <UAlert
        v-if="error"
        color="error"
        variant="soft"
        :title="error"
        :icon="'i-lucide-triangle-alert'"
      >
        <template #actions>
          <UButton
            label="重试本回合"
            icon="i-lucide-refresh-cw"
            size="sm"
            color="error"
            variant="soft"
            @click="retryFailedTurn"
          />
        </template>
      </UAlert>

      <!-- 剧情流:充满剩余空间,内部滚动 -->
      <div
        ref="chatRef"
        class="mt-4 min-h-0 flex-1 space-y-4 overflow-y-auto overscroll-y-contain rounded-xl border border-neutral-200 p-4 dark:border-neutral-700"
      >
        <div
          v-if="!started && !streaming"
          class="flex h-full flex-col items-center justify-center gap-3 text-center"
        >
          <!-- AI 开场模式且未选定场景:生成后弹模态框供左右滑选择 -->
          <template v-if="game?.opening?.mode === 'ai' && !game.opening.scene">
            <template v-if="generatingOpening">
              <UIcon
                name="i-lucide-loader-circle"
                class="size-8 animate-spin text-neutral-300"
              />
              <p class="text-sm text-neutral-500">
                AI 正在构思开场设定…
              </p>
            </template>
            <template v-else-if="openingError">
              <UIcon
                name="i-lucide-triangle-alert"
                class="size-8 text-red-300"
              />
              <p class="text-sm text-red-500">
                {{ openingError }}
              </p>
              <UButton
                label="重新生成"
                color="primary"
                icon="i-lucide-refresh-cw"
                @click="generateOpenings()"
              />
            </template>
            <template v-else>
              <UIcon
                name="i-lucide-sparkles"
                class="size-8 text-neutral-300"
              />
              <p class="text-sm text-neutral-500">
                故事尚未开始。以「{{ playerName }}」的身份进入《{{ work?.title || '' }}》，AI 将为你生成开场设定。
              </p>
              <UButton
                label="开始故事"
                color="primary"
                icon="i-lucide-play"
                @click="onStartStory()"
              />
            </template>
          </template>
          <!-- 章节开场/背景故事开场:直接开始 -->
          <template v-else>
            <UIcon
              name="i-lucide-sparkles"
              class="size-8 text-neutral-300"
            />
            <p class="text-sm text-neutral-500">
              故事尚未开始。以「{{ playerName }}」的身份进入《{{ work?.title || '' }}》
              <template v-if="game?.opening?.mode === 'beat'">
                ，将从「{{ game.opening.beatTitle || '所选细纲段' }}」的情节开始演绎。
              </template>
              <template v-else-if="game?.opening?.mode === 'custom'">
                ，将按你提供的背景故事开场。
              </template>
              <template v-else>
                ，AI 将为你铺设开场。
              </template>
            </p>
            <UButton
              label="开始故事"
              color="primary"
              icon="i-lucide-play"
              @click="sendTurn()"
            />
          </template>
        </div>

        <template v-else>
          <UButton
            v-if="hiddenHistoryCount > 0"
            label="加载更早剧情"
            icon="i-lucide-chevron-up"
            color="neutral"
            variant="ghost"
            size="xs"
            block
            @click="showMoreHistory"
          />
          <div
            v-for="m in visibleMessages"
            :key="m.id"
            class="text-sm"
            :class="m.role === 'user' ? 'flex justify-end' : ''"
          >
            <div
              v-if="m.role === 'user'"
              class="max-w-[85%] cursor-pointer select-none rounded-2xl rounded-br-sm border border-primary-500/40 bg-primary-500/15 px-4 py-2.5"
              @click="openRollbackMenu($event, m)"
            >
              <p class="flex items-center gap-1 text-xs font-semibold text-primary-500">
                <UIcon
                  name="i-lucide-user-round"
                  class="size-3.5"
                />
                {{ playerName }}的行动
              </p>
              <p class="mt-1 whitespace-pre-line font-medium text-neutral-800 dark:text-neutral-100">
                {{ m.content }}
              </p>
            </div>
            <div
              v-else
              class="group relative pr-7"
            >
              <p class="whitespace-pre-line leading-relaxed text-neutral-700 dark:text-neutral-200">
                {{ m.content }}
              </p>
              <!-- 剧情朗读:旁白 + 引号对白按角色音色分段播报(配音设置见顶栏「配音」) -->
              <button
                type="button"
                class="absolute right-0 top-0 rounded p-1 transition"
                :class="isVoiceActiveFor(m.id)
                  ? 'text-primary-500 opacity-100'
                  : 'text-neutral-400 opacity-50 hover:text-primary-500 hover:opacity-100 md:opacity-0 md:group-hover:opacity-100'"
                :title="isVoiceActiveFor(m.id) ? '停止朗读' : '朗读本段'"
                @click="toggleNarratorVoiceover(m.id, m.content)"
              >
                <UIcon
                  :name="isVoiceActiveFor(m.id) ? 'i-lucide-square' : 'i-lucide-volume-2'"
                  class="size-4"
                />
              </button>
            </div>
          </div>

          <div
            v-if="streaming && !awaitingOptions"
            class="text-sm"
          >
            <p
              class="whitespace-pre-line leading-relaxed text-neutral-700 dark:text-neutral-200"
              title="点击立即显示全文"
              @click="flushStream"
            >
              {{ streamDisplay }}<span class="animate-pulse">▍</span>
            </p>
          </div>
        </template>
      </div>

      <!-- 底部固定:开始行动(打开行动抽屉)/ 生成中停止 + 异常恢复入口 -->
      <footer class="shrink-0 space-y-2 pb-3 pt-3">
        <!-- 上一条行动未获回应(叙事失败):重试入口 -->
        <div
          v-if="pendingAction && !streaming"
          class="flex h-11 items-center justify-center gap-2 rounded-lg border border-dashed border-neutral-300 text-sm text-neutral-400 dark:border-neutral-700"
        >
          <UIcon name="i-lucide-hourglass" />
          上一条行动未获回应
          <UButton
            label="重试本回合"
            icon="i-lucide-refresh-cw"
            size="xs"
            color="neutral"
            variant="soft"
            @click="retryFailedTurn"
          />
        </div>

        <!-- 旁白已上屏但选项缺失/为空:重新生成选项 -->
        <div
          v-if="needsOptionsRetry"
          class="flex justify-center"
        >
          <UButton
            label="重新生成选项"
            icon="i-lucide-refresh-cw"
            size="sm"
            color="neutral"
            variant="soft"
            @click="retryOptionsPhase"
          />
        </div>

        <p class="text-xs text-neutral-500">
          点击自己的行动气泡，可回滚到该行动之前重新选择。
        </p>

        <!-- 开始行动:打开行动抽屉(选项 + 自由输入),样式同行动发送按钮;生成中按阶段切换:
             叙事流接收中 = 停止 / 流结束→打字机播完 = 快进(占用开始行动位置) / 播完→选项结算 = 生成选项中 -->
        <UButton
          v-if="!streaming"
          block
          icon="i-lucide-send"
          color="primary"
          :disabled="!started"
          data-options-drawer-trigger
          @click="optionsDrawerOpen = true"
        >
          开始行动
        </UButton>
        <UButton
          v-else
          block
          :label="narrReady ? '快进' : (awaitingOptions ? '生成选项中…' : '停止')"
          :icon="narrReady ? 'i-lucide-chevrons-right' : (awaitingOptions ? undefined : 'i-lucide-square')"
          :loading="awaitingOptions"
          loading-icon="i-lucide-loader-circle"
          :color="narrReady ? 'primary' : 'error'"
          variant="outline"
          @click="stopTurn"
        />
      </footer>

      <!-- 行动选项抽屉:底部滑出、无覆盖层、不锁定页面交互;新选项就绪自动展开 -->
      <UDrawer
        v-model:open="optionsDrawerOpen"
        :overlay="false"
        :modal="false"
      >
        <template #content>
          <div
            data-options-drawer
            class="flex max-h-[60vh] flex-col gap-2 p-3"
          >
            <!-- 标题行:行动选项 + 换一波 -->
            <div class="flex items-center justify-between">
              <p class="flex items-center gap-1.5 text-xs font-semibold text-neutral-500 dark:text-neutral-400">
                <UIcon
                  name="i-lucide-list-checks"
                  class="size-3.5"
                />
                行动选项
              </p>
              <UButton
                size="xs"
                color="neutral"
                variant="ghost"
                icon="i-lucide-dices"
                :loading="regeneratingOptions"
                :disabled="regeneratingOptions"
                @click="regenerateOptions"
              >
                换一波选项
              </UButton>
            </div>

            <!-- 选项按钮:每项带编辑入口,编辑态原地变成输入框(回车发送 / Esc 取消);超高内部滚动 -->
            <div class="grid gap-2 overflow-y-auto">
              <template
                v-for="(o, i) in options"
                :key="o.idx"
              >
                <!-- 编辑态:autoresize 随内容自动增高,超过 6 行内部滚动 -->
                <div
                  v-if="editingOption === o.idx"
                  class="flex items-stretch gap-1"
                >
                  <UTextarea
                    v-model="editingText"
                    autoresize
                    autofocus
                    size="md"
                    :rows="1"
                    :maxrows="6"
                    class="min-w-0 flex-1"
                    @keydown="onEditKeyDown"
                  />
                  <UButton
                    icon="i-lucide-x"
                    color="neutral"
                    variant="soft"
                    aria-label="取消编辑"
                    @click="cancelEditOption"
                  />
                  <UButton
                    icon="i-lucide-send"
                    color="primary"
                    :disabled="!editingText.trim()"
                    aria-label="发送修改后的行动"
                    @click="sendEditedOption"
                  />
                </div>
                <!-- 展示态 -->
                <div
                  v-else
                  class="flex items-stretch gap-1"
                >
                  <UButton
                    color="neutral"
                    variant="soft"
                    :disabled="regeneratingOptions"
                    class="min-w-0 flex-1 h-auto py-2.5 leading-snug option-fade-in"
                    :style="{ animationDelay: `${i * 120}ms` }"
                    @click="pickOption(o.text)"
                  >
                    <span class="flex w-full items-center gap-2">
                      <span class="shrink-0 font-semibold text-neutral-400">&gt;</span>
                      <span class="min-w-0 flex-1 whitespace-pre-line text-left">{{ o.text }}</span>
                      <UIcon
                        name="i-lucide-arrow-right"
                        class="size-4 shrink-0 text-neutral-400"
                      />
                    </span>
                  </UButton>
                  <UButton
                    icon="i-lucide-pencil"
                    color="neutral"
                    variant="soft"
                    class="shrink-0"
                    :disabled="regeneratingOptions"
                    aria-label="编辑此选项"
                    @click="startEditOption(o.idx, o.text)"
                  />
                </div>
              </template>
            </div>

            <!-- 自由输入:textarea 右下角悬浮「发送 / 全屏」按钮(无生成选项时也可直接输入) -->
            <p
              v-if="!options.length"
              class="text-xs text-neutral-400"
            >
              本回合暂无生成的选项，可直接自由输入行动。
            </p>
            <div class="border-t border-neutral-200 pt-2 dark:border-neutral-800">
              <div class="relative">
                <UTextarea
                  v-model="input"
                  autoresize
                  size="md"
                  :rows="1"
                  :maxrows="6"
                  class="min-w-0 w-full"
                  :ui="{ base: 'pr-3 pb-11' }"
                  :placeholder="started ? '自由输入你的行动…' : '开始故事后即可输入行动'"
                  :disabled="!started || streaming"
                  @keydown="onFreeInputKeyDown"
                />
                <div class="absolute bottom-2 right-2 flex flex-col gap-1">
                  <UButton
                    icon="i-lucide-maximize"
                    size="xs"
                    color="neutral"
                    variant="soft"
                    aria-label="全屏输入"
                    :disabled="!started || streaming"
                    @click="fullscreenInputOpen = true"
                  />
                  <UButton
                    icon="i-lucide-send"
                    size="xs"
                    color="primary"
                    aria-label="发送行动"
                    :disabled="!started || !input.trim() || streaming"
                    @click="sendInput"
                  />
                </div>
              </div>

              <!-- 换行提示:按设备类型给出对应键位 -->
              <p class="mt-1 text-xs text-neutral-400">
                {{ isCoarsePointer ? '回车可以换行' : 'Shift + 回车可以换行' }}
              </p>
            </div>

            <!-- 收起:抽屉最下部 -->
            <UButton
              block
              color="primary"
              variant="subtle"
              trailing-icon="i-lucide-chevron-down"
              @click="optionsDrawerOpen = false"
            >
              收起
            </UButton>
          </div>
        </template>
      </UDrawer>

      <!-- 全屏输入模态框:输入区占满宽高,键位规则与抽屉输入一致 -->
      <UModal
        v-model:open="fullscreenInputOpen"
        fullscreen
        title="自由输入行动"
        :ui="{ body: 'min-h-0 flex-1 overflow-hidden' }"
      >
        <template #body>
          <div class="flex h-full flex-col gap-3">
            <UTextarea
              v-model="input"
              class="min-h-0 w-full flex-1"
              size="lg"
              :rows="12"
              :ui="{ base: 'h-full resize-none' }"
              :placeholder="started ? '自由输入你的行动…' : '开始故事后即可输入行动'"
              :disabled="!started || streaming"
              @keydown="onFreeInputKeyDown"
            />
            <div class="flex items-center justify-between gap-2">
              <p class="text-xs text-neutral-400">
                {{ isCoarsePointer ? '回车可以换行，输完点「发送行动」' : 'Shift + 回车可以换行，回车直接发送' }}
              </p>
              <UButton
                icon="i-lucide-send"
                color="primary"
                :disabled="!started || !input.trim() || streaming"
                @click="sendFromFullscreen"
              >
                发送行动
              </UButton>
            </div>
          </div>
        </template>
      </UModal>

      <!-- 回滚菜单 -->
      <Teleport to="body">
        <div
          v-if="rollbackMenu"
          class="fixed inset-0 z-40"
          @click="rollbackMenu = null"
          @contextmenu.prevent="rollbackMenu = null"
        />
        <div
          v-if="rollbackMenu"
          class="fixed z-50 w-56 rounded-lg border border-neutral-200 bg-white p-1 shadow-lg dark:border-neutral-800 dark:bg-neutral-900"
          :style="{ left: `${rollbackMenu.x}px`, top: `${rollbackMenu.y}px` }"
        >
          <UButton
            label="回到这一步重新选择"
            icon="i-lucide-rotate-ccw"
            color="primary"
            variant="soft"
            block
            @click="rollbackAction"
          />
        </div>
      </Teleport>

      <!-- 生成中回滚确认:剧情还在生成时选择回滚,先确认放弃当前生成 -->
      <UModal
        v-model:open="rollbackAbortOpen"
        title="当前正在生成"
        :ui="{ content: 'sm:max-w-sm' }"
      >
        <template #body>
          <p class="text-sm text-neutral-600 dark:text-neutral-300">
            剧情还在生成中,回滚会立即放弃当前生成进度,并恢复到该行动之前的状态。确定要放弃吗?
          </p>
        </template>
        <template #footer>
          <div class="flex justify-end gap-2">
            <UButton
              label="继续生成"
              color="neutral"
              variant="outline"
              @click="rollbackAbortOpen = false"
            />
            <UButton
              label="放弃并回滚"
              icon="i-lucide-rotate-ccw"
              color="error"
              @click="confirmRollbackAbort"
            />
          </div>
        </template>
      </UModal>

      <!-- AI 开场选择模态框:左右滑动/箭头切换开场设定,确认后开始故事 -->
      <UModal
        v-model:open="openingModalOpen"
        title="选择开场设定"
        description="左右滑动或点击箭头切换,选择后开始故事"
        :ui="{ content: 'sm:max-w-lg' }"
      >
        <template #body>
          <p
            v-if="openingError && !openingCards?.length"
            class="text-sm text-red-500"
          >
            {{ openingError }}
          </p>
          <div
            v-if="openingCards?.length"
            class="flex flex-col gap-4"
          >
            <!-- 左右滑切换的开场卡 -->
            <div
              class="relative overflow-hidden rounded-xl border border-neutral-200 dark:border-neutral-700"
              @touchstart.passive="onOpeningSwipeStart"
              @touchend.passive="onOpeningSwipeEnd"
            >
              <div
                class="flex transition-transform duration-300 ease-out"
                :style="{ transform: `translateX(-${openingPick * 100}%)` }"
              >
                <div
                  v-for="(c, i) in openingCards"
                  :key="i"
                  class="w-full shrink-0 px-4 py-3"
                >
                  <p class="flex items-center gap-1.5 text-sm font-semibold text-highlighted">
                    <UIcon
                      name="i-lucide-sparkles"
                      class="size-4 shrink-0"
                    />
                    {{ c.title }}
                  </p>
                  <p class="mt-2 whitespace-pre-line text-sm text-neutral-600 dark:text-neutral-300">
                    {{ c.scene }}
                  </p>
                </div>
              </div>
            </div>

            <!-- 分页指示 + 左右箭头 -->
            <div class="flex items-center justify-between gap-3">
              <UButton
                icon="i-lucide-chevron-left"
                color="neutral"
                variant="soft"
                square
                size="sm"
                :disabled="openingPick === 0"
                aria-label="上一个开场"
                @click="openingPrev()"
              />
              <div class="flex items-center gap-1.5">
                <span
                  v-for="(c, i) in openingCards"
                  :key="i"
                  class="size-2 rounded-full transition-colors"
                  :class="i === openingPick ? 'bg-primary-500' : 'bg-neutral-300 dark:bg-neutral-700'"
                />
              </div>
              <UButton
                icon="i-lucide-chevron-right"
                color="neutral"
                variant="soft"
                square
                size="sm"
                :disabled="openingPick >= openingCards.length - 1"
                aria-label="下一个开场"
                @click="openingNext()"
              />
            </div>

            <UButton
              label="以选中的开场开始"
              color="primary"
              icon="i-lucide-play"
              block
              :loading="generatingOpening"
              @click="confirmOpening()"
            />
          </div>
          <div
            v-else-if="!openingError"
            class="flex justify-center py-6"
          >
            <UIcon
              name="i-lucide-loader-circle"
              class="size-6 animate-spin text-neutral-300"
            />
          </div>
        </template>
      </UModal>
    </div>
  </div>
</template>

<style scoped>
/* 选项逐个淡入:间隔 120ms 依次出现 */
.option-fade-in {
  opacity: 0;
  animation: option-fade-in 0.4s ease-out both;
}

@keyframes option-fade-in {
  from {
    opacity: 0;
    transform: translateY(8px);
  }
  to {
    opacity: 1;
    transform: translateY(0);
  }
}
</style>
