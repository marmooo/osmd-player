import { Midy } from "https://cdn.jsdelivr.net/gh/marmooo/midy@0.7.6/dist/midy.wasm.js";
import { writeMidi } from "https://cdn.jsdelivr.net/npm/midi-file@1.2.4/+esm";
import {
  strFromU8,
  unzipSync,
} from "https://cdn.jsdelivr.net/npm/fflate@0.8.3/+esm";
import * as osmdModule from "https://cdn.jsdelivr.net/npm/opensheetmusicdisplay@3.0.0/+esm";
import {
  Alert,
  Modal,
  Offcanvas,
} from "https://cdn.jsdelivr.net/npm/bootstrap@5.3.8/+esm";
import { MIDIPlayer } from "https://cdn.jsdelivr.net/npm/@marmooo/midi-player@0.1.0/+esm";

function toggleDarkMode() {
  const html = document.documentElement;
  const newTheme = html.getAttribute("data-bs-theme") === "dark"
    ? "light"
    : "dark";
  html.setAttribute("data-bs-theme", newTheme);
  localStorage.setItem("darkMode", newTheme);
}

document.getElementById("toggleDarkMode").onclick = toggleDarkMode;

// OSMD は UMD ビルド。+esm の変換結果が名前付きエクスポートでも default のみでも動くようにする
const { OpenSheetMusicDisplay, TransposeCalculator } =
  osmdModule.OpenSheetMusicDisplay ? osmdModule : osmdModule.default;

// ?q=<楽譜のURL> が付いていれば、音源・描画ライブラリの初期化と並行して、先に取りに行く
const scoreUrl = new URLSearchParams(location.search).get("mxl");
let scoreRequest = null; // { url, promise }
if (scoreUrl) {
  let promise;
  try {
    promise = fetch(scoreUrl);
  } catch (err) {
    promise = Promise.reject(err);
  }
  promise.catch(() => {}); // 失敗は、開くときにまとめて知らせる
  scoreRequest = { url: scoreUrl, promise };
}

// 最初に開く曲は、ページごとに <body data-sample="..." data-sample-title="..."> で決める
// (日本語ページは蛍の光、英語ページは Auld Lang Syne)。パスは index.js と同じ場所が基準
// (ページの URL の末尾に / があってもなくても、同じ場所を指す)
const SAMPLE_URL = new URL(document.body.dataset.sample, import.meta.url);
const SAMPLE_TITLE = document.body.dataset.sampleTitle;

// 画面に出す文言は、多言語化のため HTML の <template id="messages"> に言語ごとに書いてある。
// {name} の部分は、msg() の引数で置き換える
function readMessages() {
  const template = document.querySelector("#messages");
  const elements = template.content.querySelectorAll("[data-key]");
  const messages = new Map();
  for (let i = 0; i < elements.length; i++) {
    messages.set(elements[i].dataset.key, elements[i].textContent);
  }
  return messages;
}
const MESSAGES = readMessages();

function msg(key, params = {}) {
  const text = MESSAGES.get(key);
  if (text === undefined) {
    console.error(`Missing message: ${key}`);
    return key;
  }
  return text.replace(
    /\{(\w+)\}/g,
    (match, name) => name in params ? String(params[name]) : match,
  );
}

// DOM要素参照
const osmdContainer = document.querySelector("#osmdCanvas");
const osmdViewport = document.querySelector("#osmdViewport");
const viewportContainer = document.querySelector("#viewportContainer");
const playerRoot = document.querySelector("#player");
const langSelect = document.querySelector("#lang");
const soundFontModalElement = document.querySelector("#soundFontModal");
const soundFontList = document.querySelector("#soundFontList");
const soundFontModal = new Modal(soundFontModalElement);

const btnPrint = document.querySelector("#btnPrint");
const transposeSelect = document.querySelector("#transposeSelect");
const btnZoomOut = document.querySelector("#btnZoomOut");
const btnZoomIn = document.querySelector("#btnZoomIn");
const zoomLevelLabel = document.querySelector("#zoomLevel");

const loadingOverlay = document.querySelector("#loadingOverlay");
const loadingTitle = document.querySelector("#loadingTitle");
const loadingDetail = document.querySelector("#loadingDetail");
const loadingProgress = document.querySelector("#loadingProgress");

const fileInput = document.querySelector("#fileInput");

const chkMeasure = document.querySelector("#chkMeasure");
const tracksLabel = document.querySelector("#tracksLabel");
const trackList = document.querySelector("#trackList");
const btnShowAllTracks = document.querySelector("#btnShowAllTracks");
const chkNotes = document.querySelector("#chkNotes");
const chkCursor = document.querySelector("#chkCursor");
const chkLyrics = document.querySelector("#chkLyrics");
const chkNoteNames = document.querySelector("#chkNoteNames");
const noteNameSystemSelect = document.querySelector("#noteNameSystem");
const lyricsLabel = document.querySelector("#lyricsLabel");
const cursorStyle = document.querySelector("#cursorStyle");

// 設定パネルは、navbar と再生バーの下から始める (ボタンやシークバーを隠さない)
const settingsPanel = document.querySelector("#settings");
const appHeader = document.querySelector("header");
const btnSettings = document.querySelector("#btnSettings");
const btnSettingsClose = document.querySelector("#btnSettingsClose");
// 後ろは暗くせず (backdrop)、開いたままでも楽譜をスクロールできる (scroll)
const settingsOffcanvas = new Offcanvas(settingsPanel, {
  backdrop: false,
  scroll: true,
});
function placeSettingsPanel() {
  settingsPanel.style.top = appHeader.getBoundingClientRect().bottom + "px";
}
settingsPanel.addEventListener("show.bs.offcanvas", placeSettingsPanel);
globalThis.addEventListener("resize", placeSettingsPanel);
btnSettings.addEventListener("click", () => {
  settingsOffcanvas.toggle();
  btnSettings.blur();
});
btnSettingsClose.addEventListener("click", () => settingsOffcanvas.hide());

const TICKS_PER_BEAT = 480;
const NOTE_VELOCITY = 85;

// OSMD標準の複数カーソル: [0] = 現在の小節ハイライト, [1] = 現在の音符カーソル
// type: 0 = 現在の音符を帯でハイライト / 1 = 音符の左の縦線 / 3 = 現在の小節
const MEASURE_CURSOR_OPTIONS = {
  type: 3,
  color: "#6366f1",
  alpha: 0.12,
  follow: true,
};
const NOTE_CURSOR_OPTIONS = {
  thin: { type: 1, color: "#2563eb", alpha: 0.9, follow: true },
  band: { type: 0, color: "#2563eb", alpha: 0.35, follow: true },
};
const NOTE_COLOR = "#2563eb";
const DEFAULT_NOTE_COLOR = "#000000";
const NOTE_COLOR_OPTIONS = {
  applyToNoteheads: true,
  applyToStem: true,
  applyToFlag: true,
  applyToBeams: false,
  applyToLedgerLines: true,
  applyToModifiers: true,
  applyToSlurs: false,
  applyToTies: false,
};

// 内部状態
let osmd = null;
let audioContext = null;
let midy = null;
let midiPlayer = null; // @marmooo/midi-player (Midy の再生・一時停止・音量・ループ・速度・シークバーを持つ)
let isStarting = false; // start()/resume() を呼んでから再生が始まるまで
let seekPending = false; // 再生中に seekTo() してから "seeked" イベントが来るまで
// 楽譜の見た目 (他プレイヤーと揃える用)。scale=初期ズーム。余白は HTML の .score-viewport の padding
const SCORE_VIEW = {
  scale: 1.0,
};
let currentZoom = SCORE_VIEW.scale;
// "page" = 通常の段組み、"horizontal" = 1段の横スクロール (alphaTab LayoutMode.Horizontal 相当)
let layoutMode = "page";
let lastFollowMeasure = null; // 横スクロール時、1小節ごとの左送り検出用

// ---- タイトル・作曲者・作詞者・歌詞のフォント／サイズ設定 ----
// OSMD は EngravingRules で高さ（五線間隔単位）と DefaultFontFamily を指定できる。
// 単位: 1.0 ≒ 五線の線間隔。ズームに比例して拡大縮小される。
// null の項目はライブラリ既定のまま（現状の表示を変えない）。
// 参考: EngravingRules.SheetTitleHeight 等 / IOSMDOptions.defaultFontFamily
const HEADER_FONT = {
  // 共通フォントファミリー（タイトル・作曲者・作詞者・歌詞などテキスト全般）
  // 既定: "Times New Roman"。CSS で使えるファミリー名。
  defaultFontFamily: null, // 例: '"Noto Serif JP", "Times New Roman", serif'

  // 各ラベルの高さ（Sheet*Height）。既定値の目安:
  //   SheetTitleHeight = 4.0, SheetSubtitleHeight = 2.0,
  //   SheetComposerHeight = 2.0, SheetAuthorHeight = 2.0
  // fitHeaderToWidth() が幅に合わせてさらに縮めることがある。
  titleHeight: null, // 例: 4.0
  subtitleHeight: null, // 例: 2.0
  composerHeight: null, // 例: 2.0
  lyricistHeight: null, // 例: 2.0 (SheetAuthorHeight)
  // 音符下の歌詞サイズを直接変える専用ルールは弱い。
  // LyricsHeight / BetweenLyricsDistance 等がバージョンによって存在するが、
  // 確実に効く項目ではないため、ここではコメントのみ。
  // lyricsHeight: null, // 設定項目として弱い・バージョン依存のため未使用
};

let animFrameId = 0;
let totalSec = 0; // 元のテンポでの曲の長さ (秒)
let positionSec = 0; // 現在位置 (元のテンポでの秒)
let pendingStartSec = 0; // 停止中にシークした位置 (start() は必ず先頭から始まるので "started" 後に適用)
let stepTimes = []; // カーソル各ステップの開始時刻 (元のテンポでの秒)
let currentStep = 0;
let stepTimestamps = []; // 各ステップの楽譜上の位置 (Fraction)
let stepContinuous = []; // 次のステップへ連続して進む (リピート等でジャンプしない) か
let stepNotes = []; // 各ステップの音符 (Note)
let transposeSemitones = 0; // 移調 (半音)。楽譜を切り替えても保つ
let suppressStopReset = false; // MIDIを差し替えるために止めるとき、位置のリセットを抑える
let tickToSecond = (_tick) => 0; // 楽譜のティック -> 元のテンポでの秒 (テンポ変化込み)
let noteSteps = new Map(); // 音符の SVG 要素 -> ステップ (クリックで再生位置を決めるため)
let stepX = []; // 各ステップの x 座標 (OSMD単位) と所属する段
let stepSystems = [];
let stepMeasures = []; // 各ステップの小節キー (横スクロール時の1小節送り用)
let smoothSteps = []; // 次のステップまで、カーソルを補間して動かせるか
let cursorOffsetX = 0; // x 座標 → カーソルの left(px) 変換の定数項 (カーソル更新時に実測)
let notesActive = false; // 音符の色付けを表示する状態か
let coloredNotes = [];

// 時間フォーマット関数 (秒 -> mm:ss)
// アイコンの切り替え。アイコンは HTML に埋め込んだ SVG スプライト (<symbol id="bi-名前">) を <use> で呼び出している
// ---- 演奏データ (楽譜ごとに1回。表示する楽器とは無関係に、全楽器を演奏する) ----
function buildAudio() {
  const instruments = osmd.sheet.Instruments;

  // 楽器ごとにMIDIチャンネルを割り当てる (チャンネル9はパーカッション専用)
  const channelOf = new Map();
  const programs = [];
  let nextChannel = 0;
  for (let i = 0; i < instruments.length; i++) {
    const instrument = instruments[i];
    const midiId = instrument.MidiInstrumentId;
    let channel = 9;
    if (midiId !== 128) {
      if (nextChannel === 9) nextChannel++;
      channel = Math.min(nextChannel, 15);
      nextChannel++;
      programs.push({ channel, program: midiId >= 0 ? midiId : 0 });
    }
    channelOf.set(instrument, channel);
  }

  const measureInstances = []; // 展開後の小節 (リピートで同じ小節が何度も出る) { start, duration, numerator, denominator } (全音符単位)
  const events = []; // { tick, order, ... } order: 0 = tempo, 1 = noteOff, 2 = noteOn
  const tempoChanges = []; // { tick, microsecondsPerBeat }
  let endTick = 0;
  let lastBpm = 0;
  let firstBpm = 0;

  // カーソル用のイテレータは非表示の楽器だけの位置を飛ばしてしまうので、
  // 演奏用には楽譜の先頭から全ての位置を辿る別のイテレータを使う
  const iterator = osmd.sheet.MusicPartManager.getIterator();
  while (!iterator.EndReached) {
    // CurrentEnrolledTimestamp はリピートを展開した時刻 (全音符単位)
    const tick = Math.round(
      iterator.CurrentEnrolledTimestamp.RealValue * 4 * TICKS_PER_BEAT,
    );

    // 小節の頭 (リピートを展開した時刻)。小節内のどのステップからでも同じ値になる
    const measure = iterator.CurrentMeasure;
    if (measure) {
      const measureStart = iterator.CurrentEnrolledTimestamp.RealValue -
        (iterator.currentTimeStamp.RealValue -
          measure.AbsoluteTimestamp.RealValue);
      if (
        measureInstances.length === 0 ||
        measureStart >
          measureInstances[measureInstances.length - 1].start + 1e-9
      ) {
        const timeSignature = measure.ActiveTimeSignature;
        measureInstances.push({
          start: measureStart,
          duration: measure.Duration.RealValue,
          numerator: timeSignature ? timeSignature.Numerator : 4,
          denominator: timeSignature ? timeSignature.Denominator : 4,
        });
      }
    }

    const bpm = iterator.CurrentBpm > 0 ? iterator.CurrentBpm : 120;
    if (bpm !== lastBpm) {
      if (firstBpm === 0) firstBpm = bpm;
      const microsecondsPerBeat = Math.round(60000000 / bpm);
      tempoChanges.push({ tick, microsecondsPerBeat });
      events.push({ tick, order: 0, type: "setTempo", microsecondsPerBeat });
      lastBpm = bpm;
    }

    const entries = iterator.CurrentAudibleVoiceEntries();
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i];
      if (entry.IsGrace) continue;
      const notes = entry.Notes;
      for (let j = 0; j < notes.length; j++) {
        const note = notes[j];
        if (note.isRest() || note.IsGraceNote) continue;

        // タイの途中・終わりの音は、先頭の音に長さを足して1音として鳴らす
        const tie = note.NoteTie;
        if (tie && tie.StartNote !== note) continue;
        let length = 0;
        if (tie) {
          for (let k = 0; k < tie.Notes.length; k++) {
            length += tie.Notes[k].Length.RealValue;
          }
        } else {
          length = note.Length.RealValue;
        }

        const channel = channelOf.get(note.ParentStaff.ParentInstrument) ?? 0;
        // OSMDのhalfToneはMIDIより12低い。Sheet.Transpose の移調は halfTone に含まれているので、ここでは足さない。
        // ただし打楽器のチャンネル (9) は音高ではなく楽器の割り当てなので、移調を取り除く
        const noteNumber = Math.max(
          0,
          Math.min(
            127,
            note.halfTone + 12 - (channel === 9 ? transposeSemitones : 0),
          ),
        );
        const offTick = tick +
          Math.max(1, Math.round(length * 4 * TICKS_PER_BEAT));
        events.push({
          tick,
          order: 2,
          type: "noteOn",
          channel,
          noteNumber,
          velocity: NOTE_VELOCITY,
        });
        events.push({
          tick: offTick,
          order: 1,
          type: "noteOff",
          channel,
          noteNumber,
          velocity: 0,
        });
        if (offTick > endTick) endTick = offTick;
      }
    }
    iterator.moveToNext();
  }

  // テンポ変化を考慮してティックを秒に変換
  tickToSecond = (tick) => {
    let sec = 0;
    for (let i = 0; i < tempoChanges.length; i++) {
      const startTick = tempoChanges[i].tick;
      if (tick <= startTick) break;
      const nextTick = i + 1 < tempoChanges.length
        ? tempoChanges[i + 1].tick
        : Infinity;
      const span = Math.min(tick, nextTick) - startTick;
      sec += (span / TICKS_PER_BEAT) *
        (tempoChanges[i].microsecondsPerBeat / 1000000);
    }
    return sec;
  };

  // メトロノームの拍 (楽譜上の秒)
  metronomeBeats = [];
  for (let i = 0; i < measureInstances.length; i++) {
    const measureInstance = measureInstances[i];
    const beats = measureBeatPositions(
      measureInstance.duration,
      measureInstance.numerator,
      measureInstance.denominator,
    );
    for (let j = 0; j < beats.length; j++) {
      const tick = Math.round(
        (measureInstance.start + beats[j].position) * 4 * TICKS_PER_BEAT,
      );
      metronomeBeats.push({ sec: tickToSecond(tick), accent: beats[j].accent });
    }
  }

  // ティック順 (同じティックなら テンポ → noteOff → noteOn)
  events.sort((
    a,
    b,
  ) => (a.tick !== b.tick ? a.tick - b.tick : a.order - b.order));

  const track = [];
  for (let i = 0; i < programs.length; i++) {
    track.push({
      deltaTime: 0,
      channel: programs[i].channel,
      type: "programChange",
      programNumber: programs[i].program,
    });
  }
  let lastTick = 0;
  for (let i = 0; i < events.length; i++) {
    const event = events[i];
    const deltaTime = event.tick - lastTick;
    lastTick = event.tick;
    if (event.type === "setTempo") {
      track.push({
        deltaTime,
        meta: true,
        type: "setTempo",
        microsecondsPerBeat: event.microsecondsPerBeat,
      });
    } else {
      track.push({
        deltaTime,
        channel: event.channel,
        type: event.type,
        noteNumber: event.noteNumber,
        velocity: event.velocity,
      });
    }
  }
  track.push({
    deltaTime: Math.max(0, endTick - lastTick) + TICKS_PER_BEAT,
    meta: true,
    type: "endOfTrack",
  });

  const midiBytes = new Uint8Array(writeMidi({
    header: { format: 0, numTracks: 1, ticksPerBeat: TICKS_PER_BEAT },
    tracks: [track],
  }));
  return {
    midiBytes,
    totalSec: tickToSecond(endTick),
    bpm: Math.round(firstBpm || 120),
  };
}

// ---- カーソルのステップ (表示する楽器が変わるたびに作り直す) ----
// osmd.cursor.next() と同じ進み方 (moveToNextVisibleVoiceEntry) で辿るので、カーソルと必ず対応する
function buildCursorSteps() {
  const timestamps = [];
  const notesOfSteps = [];
  const times = [];
  const absoluteValues = [];
  const enrolledValues = [];
  const measureKeys = [];

  const iterator = osmd.cursors[0].Iterator.clone();
  while (!iterator.EndReached) {
    timestamps.push(iterator.currentTimeStamp.clone());
    absoluteValues.push(iterator.currentTimeStamp.RealValue);
    enrolledValues.push(iterator.CurrentEnrolledTimestamp.RealValue);
    times.push(
      tickToSecond(
        Math.round(
          iterator.CurrentEnrolledTimestamp.RealValue * 4 * TICKS_PER_BEAT,
        ),
      ),
    );

    const visibleNotes = [];
    const visibleEntries = iterator.CurrentVisibleVoiceEntries();
    for (let i = 0; i < visibleEntries.length; i++) {
      const entryNotes = visibleEntries[i].Notes;
      for (let j = 0; j < entryNotes.length; j++) {
        if (!entryNotes[j].isRest()) visibleNotes.push(entryNotes[j]);
      }
    }
    notesOfSteps.push(visibleNotes);
    // 小節の識別。CurrentMeasureIndex を優先 (リピート展開後の通し番号)
    const measureIndex = iterator.CurrentMeasureIndex;
    if (measureIndex != null && measureIndex >= 0) {
      measureKeys.push(`m${measureIndex}`);
    } else if (iterator.CurrentMeasure) {
      const m = iterator.CurrentMeasure;
      measureKeys.push(
        `n${m.MeasureNumber}@${
          m.AbsoluteTimestamp
            ? m.AbsoluteTimestamp.RealValue
            : timestamps.length
        }`,
      );
    } else {
      measureKeys.push(`step-${timestamps.length - 1}`);
    }
    iterator.moveToNextVisibleVoiceEntry(false);
  }

  // 次のステップが「楽譜上でも」直後に続くか (リピートやD.S.でジャンプする所では補間しない)
  const continuous = [];
  for (let i = 0; i < timestamps.length; i++) {
    let isContinuous = false;
    if (i + 1 < timestamps.length) {
      const absoluteDiff = absoluteValues[i + 1] - absoluteValues[i];
      const enrolledDiff = enrolledValues[i + 1] - enrolledValues[i];
      isContinuous = absoluteDiff > 0 &&
        Math.abs(absoluteDiff - enrolledDiff) < 1e-9;
    }
    continuous.push(isContinuous);
  }
  stepTimes = times;
  stepTimestamps = timestamps;
  stepContinuous = continuous;
  stepNotes = notesOfSteps;
  stepMeasures = measureKeys;
}

// ---- カーソル (OSMD標準) ----

// OSMDのカーソルは <img> で、大きさを width/height 属性で指定している。
// CSS (リセットや img { height: auto } など) に属性を無視されないよう、属性の値をインラインスタイルに写しておく。
function fixCursorImages() {
  const images = osmdContainer.querySelectorAll('img[id^="cursorImg"]');
  for (let i = 0; i < images.length; i++) {
    const image = images[i];
    image.style.maxWidth = "none";
    image.style.width = image.getAttribute("width") + "px";
    image.style.height = image.getAttribute("height") + "px";
  }
}

function setupCursors() {
  currentStep = 0;
  coloredNotes = []; // render() で描画し直されるので、古い音符の参照は捨てる
  for (let i = 0; i < osmd.cursors.length; i++) osmd.cursors[i].reset();
  applyCursorSettings();
}

// 各ステップの x 座標を、カーソルと同じ OSMD の計算 (calculateXPositionFromTimestamp) で求める。
// レイアウトが変わる (render) たびに計算し直す。
function computeStepLayout() {
  stepX = [];
  stepSystems = [];
  smoothSteps = [];
  for (let i = 0; i < stepTimestamps.length; i++) {
    const [x, system] = osmd.GraphicSheet.calculateXPositionFromTimestamp(
      stepTimestamps[i],
    );
    stepX.push(x);
    stepSystems.push(system);
  }
  // 音符のSVG要素 -> ステップ。リピートで同じ音符が複数回現れる場合は最初のステップにする
  noteSteps = new Map();
  for (let i = 0; i < stepNotes.length; i++) {
    for (let j = 0; j < stepNotes[i].length; j++) {
      const graphicalNote = osmd.EngravingRules.GNote(stepNotes[i][j]);
      const element = graphicalNote ? graphicalNote.getSVGGElement() : null;
      if (element && !noteSteps.has(element)) noteSteps.set(element, i);
    }
  }
  for (let i = 0; i < stepX.length; i++) {
    const next = i + 1;
    smoothSteps.push(
      next < stepX.length && stepContinuous[i] &&
        stepSystems[next] === stepSystems[i] && stepX[next] >= stepX[i],
    );
  }
  drawNoteNames();
}

// カーソル画像の left = 10 * zoom * x + 定数。定数はカーソルの更新直後に実測する
function calibrateCursorOffset() {
  const image = osmd.cursors[1].cursorElement;
  const left = parseFloat(image.style.left);
  if (Number.isNaN(left) || currentStep >= stepX.length) return;
  cursorOffsetX = left - 10 * currentZoom * stepX[currentStep];
}

// 縦線カーソルを、現在のステップから次のステップへ時刻に応じて滑らかに動かす
function applySmoothCursor(sec) {
  if (
    !chkCursor.checked || cursorStyle.value !== "smooth" ||
    currentStep >= smoothSteps.length || !smoothSteps[currentStep]
  ) return;
  const next = currentStep + 1;
  const duration = stepTimes[next] - stepTimes[currentStep];
  if (duration <= 0) return;
  const ratio = Math.min(
    1,
    Math.max(0, (sec - stepTimes[currentStep]) / duration),
  );
  const x = stepX[currentStep] + (stepX[next] - stepX[currentStep]) * ratio;
  osmd.cursors[1].cursorElement.style.left =
    (10 * currentZoom * x + cursorOffsetX) + "px";
}

// ---- 音符の色付け (OSMD標準の GraphicalNote.setColor。再レンダリング不要) ----

function clearNoteColors() {
  for (let i = 0; i < coloredNotes.length; i++) {
    coloredNotes[i].setColor(DEFAULT_NOTE_COLOR, NOTE_COLOR_OPTIONS);
  }
  coloredNotes = [];
}

function updateNoteColors() {
  clearNoteColors();
  if (!notesActive || !chkNotes.checked) return;
  const notes = osmd.cursors[1].GNotesUnderCursor();
  for (let i = 0; i < notes.length; i++) {
    if (notes[i].sourceNote.isRest()) continue;
    notes[i].setColor(NOTE_COLOR, NOTE_COLOR_OPTIONS);
    coloredNotes.push(notes[i]);
  }
}

function applyCursorSettings() {
  const measureCursor = osmd.cursors[0];
  const noteCursor = osmd.cursors[1];
  if (chkMeasure.checked) measureCursor.show();
  else measureCursor.hide();
  cursorStyle.disabled = !chkCursor.checked;
  if (!chkCursor.checked) {
    noteCursor.hide();
  } else {
    noteCursor.CursorOptions = {
      ...NOTE_CURSOR_OPTIONS[cursorStyle.value === "band" ? "band" : "thin"],
    };
    noteCursor.show();
    noteCursor.update();
    calibrateCursorOffset();
  }
  fixCursorImages();
}

// 演奏位置のカーソルが見えるように、楽譜の領域 (osmdViewport) だけをスクロールする。
// 見えているあいだは動かさず、見えなくなったら画面の真ん中に来るように動かす
function followCursorInViewport() {
  let rect = null;
  for (let i = osmd.cursors.length - 1; i >= 0; i--) { // 縦線カーソル (1) を優先し、無ければ小節の枠 (0)
    const element = osmd.cursors[i].cursorElement;
    const candidate = element && element.getBoundingClientRect();
    if (candidate && candidate.height > 0) {
      rect = candidate;
      break;
    }
  }
  if (!rect) return;
  const view = osmdViewport.getBoundingClientRect();
  const margin = 24;

  if (layoutMode === "horizontal") {
    // 1小節が終わるたびに、その小節の先頭をビュー左端付近へ
    const measure = stepMeasures[currentStep] ?? null;
    const measureChanged = measure != null && measure !== lastFollowMeasure;
    if (measure != null) lastFollowMeasure = measure;
    if (!measureChanged) return;

    // この小節の先頭ステップの x (OSMD 単位) からピクセル位置を求める
    let startStep = currentStep;
    while (startStep > 0 && stepMeasures[startStep - 1] === measure) {
      startStep--;
    }
    const xUnit = stepX[startStep];
    const xNow = stepX[currentStep];
    if (!Number.isFinite(xUnit) || !Number.isFinite(xNow)) return;

    // 現在のカーソル DOM 位置から、小節先頭の画面座標を逆算
    const dx = (xUnit - xNow) * 10 * currentZoom;
    const measureLeft = rect.left + dx;
    const left = osmdViewport.scrollLeft + (measureLeft - view.left) - margin;
    osmdViewport.scrollLeft = Math.max(0, left);
    return;
  }

  // ページ表示: 縦方向は中央寄せ
  const inY = rect.top >= view.top + margin &&
    rect.bottom <= view.bottom - margin;
  const inX = rect.left >= view.left + margin &&
    rect.right <= view.right - margin;
  if (inY && inX) return;
  const top = inY
    ? osmdViewport.scrollTop
    : osmdViewport.scrollTop + (rect.top - view.top) -
      (view.height - rect.height) / 2;
  const left = inX
    ? osmdViewport.scrollLeft
    : osmdViewport.scrollLeft + (rect.left - view.left) -
      (view.width - Math.max(rect.width, 4)) / 2;
  osmdViewport.scrollTo({
    top: Math.max(0, top),
    left: Math.max(0, left),
    behavior: "smooth",
  });
}

// 全カーソルを指定ステップへ移動 (イテレータだけ進めて、描画は最後に1回)
function moveCursorsTo(target) {
  if (target === currentStep) return;
  if (target < currentStep) {
    for (let i = 0; i < osmd.cursors.length; i++) osmd.cursors[i].reset();
    currentStep = 0;
  }
  for (let i = 0; i < osmd.cursors.length; i++) {
    const cursor = osmd.cursors[i];
    for (
      let step = currentStep;
      step < target && !cursor.Iterator.EndReached;
      step++
    ) {
      cursor.Iterator.moveToNextVisibleVoiceEntry(false);
    }
    cursor.update();
  }
  fixCursorImages();
  currentStep = target;
  calibrateCursorOffset();
  updateNoteColors();
  followCursorInViewport();
}

// 秒に対応するカーソルステップ (開始時刻が秒以下で最後のもの)
function stepAtTime(sec) {
  let low = 0;
  let high = stepTimes.length - 1;
  while (low < high) {
    const middle = Math.floor((low + high + 1) / 2);
    if (stepTimes[middle] <= sec + 0.001) low = middle;
    else high = middle - 1;
  }
  return Math.max(0, low);
}

// ---- 楽譜の頭 (タイトル・サブタイトル・作曲者) の整え方 ----
// OSMD の既定では、作曲者がタイトルと同じ高さの右端に置かれるので、タイトルが長いと重なる。
// また狭い画面ではタイトルが幅からはみ出す。そこで、作曲者はタイトル (とサブタイトル) の下の行に置き、
// 幅に収まらない行は文字の高さを縮める。
// 余白の設定 (OSMD の単位: 1 = 五線の線の間隔。ズームに比例して拡大縮小される)
const HEADER_TITLE_TOP = 2; // 楽譜の上端 → タイトル (OSMD の既定は 5。広すぎるので詰める)
const HEADER_TITLE_TO_CREDIT = 1.2; // タイトル → 作曲者・作詞者の行 (サブタイトル無し・詰める)
const HEADER_SUBTITLE_TO_CREDIT = 2.5; // 同、サブタイトルがあるとき
const HEADER_CREDIT_TO_SCORE = 1.5; // 作曲者・作詞者の行 → 最初の段 (テンポ記号がある)。0 だと、テンポ記号に近すぎる
const HEADER_LABELS = [
  { graphic: "Title", rule: "SheetTitleHeight" },
  { graphic: "Subtitle", rule: "SheetSubtitleHeight" },
  { graphic: "Composer", rule: "SheetComposerHeight" },
  { graphic: "Lyricist", rule: "SheetAuthorHeight" },
];
let headerBase = null; // OSMD 既定の値 (最初に控えておく)

function rememberHeaderDefaults() {
  const rules = osmd.EngravingRules;
  // HEADER_FONT で指定された既定サイズを、ライブラリ既定より優先して控える
  if (HEADER_FONT.titleHeight != null) {
    rules.SheetTitleHeight = HEADER_FONT.titleHeight;
  }
  if (HEADER_FONT.subtitleHeight != null) {
    rules.SheetSubtitleHeight = HEADER_FONT.subtitleHeight;
  }
  if (HEADER_FONT.composerHeight != null) {
    rules.SheetComposerHeight = HEADER_FONT.composerHeight;
  }
  if (HEADER_FONT.lyricistHeight != null) {
    rules.SheetAuthorHeight = HEADER_FONT.lyricistHeight;
  }
  if (HEADER_FONT.defaultFontFamily) {
    rules.DefaultFontFamily = HEADER_FONT.defaultFontFamily;
  }
  headerBase = { titleBottomDistance: rules.TitleBottomDistance };
  for (let i = 0; i < HEADER_LABELS.length; i++) {
    headerBase[HEADER_LABELS[i].rule] = rules[HEADER_LABELS[i].rule];
  }
}

// 楽譜を読み込んだ後、描画の前に呼ぶ
function applyHeaderLayout() {
  if (!headerBase) rememberHeaderDefaults();
  const rules = osmd.EngravingRules;
  const sheet = osmd.Sheet;
  const hasComposer = !!(sheet.Composer && sheet.Composer.text);
  const hasLyricist = !!(sheet.Lyricist && sheet.Lyricist.text);
  const hasSubtitle = !!(sheet.Subtitle && sheet.Subtitle.text);
  const hasCredit = hasComposer || hasLyricist;
  rules.TitleTopDistance = HEADER_TITLE_TOP;
  // 作曲者・作詞者の行は、最初の段の上端から (1 + HEADER_CREDIT_TO_SCORE) だけ上に置く。
  // その分だけ最初の段を下げれば、タイトルと作曲者・作詞者の間隔は変わらない
  // 小画面で作詞者(左)と作曲者(右)が同じ高さで重なるのを防ぐため、両方あるときは高さをずらす
  // (alphaTab と同様の見え方に近づける)
  const creditToScore = hasCredit ? HEADER_CREDIT_TO_SCORE : 0;
  // OSMD は lyricist.y = min(lyricist.y, composer.y) のため、作詞者を作曲者より下には置けない。
  // 作詞者を上・作曲者を下にずらして左右の重なりを防ぐ (唯一可能な縦積み)。
  const creditStack = (hasComposer && hasLyricist) ? 4 : 0;
  rules.SystemComposerDistance = 1 + creditToScore;
  rules.SystemLyricistDistance = 1 + creditToScore + creditStack;
  rules.TitleBottomDistance = headerBase.titleBottomDistance +
    (hasCredit
      ? (hasSubtitle ? HEADER_SUBTITLE_TO_CREDIT : HEADER_TITLE_TO_CREDIT) +
        creditToScore + creditStack
      : 0);
  // 文字の高さは基準に戻してから、幅に合わせて縮める (新しい楽譜に前の楽譜の縮みを持ち越さない)
  for (let i = 0; i < HEADER_LABELS.length; i++) {
    rules[HEADER_LABELS[i].rule] = headerBase[HEADER_LABELS[i].rule];
  }
}

// 描画した後に呼ぶ。幅に収まらない行は文字を縮め、収まるなら基準の大きさに戻す。変えたら true

// 描画後: 作詞者(左)と作曲者(右)が近い高さなら、作詞者を上へずらして重なりを防ぐ
function separateHeaderCredits() {
  const root = osmdContainer || document.getElementById("osmdCanvas");
  if (!root) return;
  const lyricists = root.querySelectorAll(".osmd-lyricist");
  const composers = root.querySelectorAll(".osmd-composer");
  if (!lyricists.length || !composers.length) return;
  // 各要素の bbox (SVG 座標) を見て、縦方向が近いときだけ作詞者を上へ
  for (let i = 0; i < lyricists.length; i++) {
    const ly = lyricists[i];
    const lyBox = ly.getBBox ? ly.getBBox() : null;
    if (!lyBox) continue;
    for (let j = 0; j < composers.length; j++) {
      const co = composers[j];
      const coBox = co.getBBox ? co.getBBox() : null;
      if (!coBox) continue;
      const lyMid = lyBox.y + lyBox.height / 2;
      const coMid = coBox.y + coBox.height / 2;
      const gap = Math.abs(lyMid - coMid);
      // ほぼ同じ高さなら、作詞者をフォント高さぶん上へ
      if (gap < Math.max(lyBox.height, coBox.height) * 0.9) {
        const shift = Math.max(lyBox.height, 12) * 1.15;
        const prev = ly.getAttribute("transform") || "";
        // 既存 transform を壊さないよう、translate を前に足す
        ly.setAttribute("transform", `translate(0, ${-shift}) ${prev}`.trim());
      }
    }
  }
}

function fitHeaderToWidth() {
  const rules = osmd.EngravingRules;
  const available = osmd.Sheet.pageWidth - rules.PageLeftMargin -
    rules.PageRightMargin;
  let changed = false;
  for (let i = 0; i < HEADER_LABELS.length; i++) {
    const label = osmd.GraphicSheet[HEADER_LABELS[i].graphic];
    if (!label) continue;
    const box = label.PositionAndShape;
    const width = box.BorderRight - box.BorderLeft;
    if (!(width > 0)) continue;
    const rule = HEADER_LABELS[i].rule;
    const base = headerBase[rule];
    const fitted = Math.min(base, rules[rule] * available * 0.97 / width);
    const next = Math.max(base * 0.4, fitted);
    if (Math.abs(next - rules[rule]) > 0.02) {
      rules[rule] = next;
      changed = true;
    }
  }
  return changed;
}

// ページ / 横スクロールの切り替え
// RenderSingleHorizontalStaffline: 1段の横長。render() 時に SheetMaximumWidth を使う
function applyScoreLayout() {
  if (!osmd) return;
  const horizontal = layoutMode === "horizontal";
  const rules = osmd.EngravingRules;
  rules.RenderSingleHorizontalStaffline = horizontal;
  // ブラウザが扱える十分大きな幅 (OSMD がこの幅を上限に1段を組む)
  if (horizontal && rules.SheetMaximumWidth < 100000) {
    rules.SheetMaximumWidth = 100000;
  }
  // setOptions も同期 (バージョンによってはこちらを見る)
  try {
    osmd.setOptions({ renderSingleHorizontalStaffline: horizontal });
  } catch (_) { /* ignore */ }

  const vp = document.getElementById("osmdViewport") ||
    document.querySelector(".score-viewport");
  const canvas = document.getElementById("osmdCanvas");
  if (vp) {
    vp.classList.toggle("layout-horizontal", horizontal);
    // 親の overflow-hidden でも、viewport 自身が横スクロールする
    vp.style.overflowX = horizontal ? "auto" : "";
  }
  if (canvas) {
    // w-100 だと横に伸びないので横モードでは外す
    canvas.classList.toggle("w-100", !horizontal);
    canvas.classList.toggle("layout-horizontal-surface", horizontal);
  }
}

// osmd.render() の代わりに使う。行の大きさを変えたときだけ、もう一度描く
function renderSheet() {
  applyScoreLayout();
  osmd.render();
  // 横スクロール時はヘッダ幅合わせでページ幅に押し戻さない
  if (layoutMode !== "horizontal" && headerBase && fitHeaderToWidth()) {
    osmd.render();
  }
  separateHeaderCredits();
}

// 再レンダリング (ズーム・リサイズ・表示楽器の変更時)。OSMDはrender()でカーソルを作り直すので、位置を復元する。
// 表示楽器が変わるとカーソルのステップ (非表示の楽器だけの位置は飛ばされる) も変わるので、時刻から復元する
function rerenderScore(rebuildSteps = false) {
  osmd.zoom = currentZoom;
  renderSheet();
  setupCursors();
  if (rebuildSteps) buildCursorSteps();
  computeStepLayout();
  calibrateCursorOffset();
  moveCursorsTo(stepAtTime(positionSec));
  updateNoteColors();
  applySmoothCursor(positionSec);
}

// ---- 楽器名 ----
// MusicXMLで楽器名が非表示 (print-object="no") だったり空だったりしても、名前を補って表示する。
// 優先順位: part-name > part-name-display > instrument-name > MIDIプログラム名 > "Part N"
// GM の音色名は、多言語化のため HTML の <template id="midi-instrument"> に書いてある (番号順に 128 個)
function readGmProgramNames() {
  const template = document.querySelector("#midi-instrument");
  const options = template.content.querySelectorAll("option");
  const names = [];
  for (let i = 0; i < options.length; i++) {
    names.push(options[i].textContent);
  }
  return names;
}
const GM_PROGRAM_NAMES = readGmProgramNames();

function firstText(parent, selectors) {
  for (let i = 0; i < selectors.length; i++) {
    const element = parent.querySelector(selectors[i]);
    const text = element ? element.textContent.replace(/\s+/g, " ").trim() : "";
    if (text) return text;
  }
  return "";
}

// MusicXML (テキスト) の score-part ごとの { name, abbreviation }。読めなければ空配列
function readPartNames(xmlText) {
  if (typeof xmlText !== "string" || !xmlText.trimStart().startsWith("<")) {
    return [];
  }
  const doc = new DOMParser().parseFromString(xmlText, "application/xml");
  if (doc.querySelector("parsererror")) return [];
  const scoreParts = doc.querySelectorAll("part-list > score-part");
  const names = [];
  for (let i = 0; i < scoreParts.length; i++) {
    const part = scoreParts[i];
    let name = firstText(part, [
      "part-name",
      "part-name-display display-text",
      "score-instrument > instrument-name",
    ]);
    if (!name) {
      const program = parseInt(
        firstText(part, ["midi-instrument > midi-program"]),
        10,
      );
      if (program >= 1 && program <= 128) name = GM_PROGRAM_NAMES[program - 1];
    }
    const abbreviation = firstText(part, [
      "part-abbreviation",
      "part-abbreviation-display display-text",
    ]);
    names.push({ name, abbreviation });
  }
  return names;
}

// ---- 音名表示 ----
// 音名の体系は NOTE_NAME_SYSTEMS に登録する。表示は format() の結果だけで決まるので、日本語などを足すときは
// ここに1つ足して、<select id="noteNameSystem"> に <option> を足すだけでよい (選択肢が1つの間はセレクトは隠れる)。
//   pitch = { step: 0..6 (C D E F G A B), alter: -2..2 (♭♭ ♭ 変化なし ♯ ♯♯), octave: 科学的音名の番号 (C4 = 中央のド) }
//   例 (日本語・固定ド): japanese: { label: '日本語 (ド レ ミ)', format: (pitch) => ['ド', 'レ', 'ミ', 'ファ', 'ソ', 'ラ', 'シ'][pitch.step] + ACCIDENTAL_SYMBOLS[pitch.alter + 2] }
//   例 (日本語・ハニホ): '嬰'・'変' を前に付けるなど、format() の中で自由に組み立てられる
const ACCIDENTAL_SYMBOLS = ["♭♭", "♭", "", "♯", "♯♯"];
const NOTE_NAME_SYSTEMS = {
  english: {
    label: "English (C D E)",
    format: (pitch) =>
      "CDEFGAB"[pitch.step] + ACCIDENTAL_SYMBOLS[pitch.alter + 2],
  },
};

function setupNoteNameSystems(select) {
  for (const key of Object.keys(NOTE_NAME_SYSTEMS)) {
    const option = document.createElement("option");
    option.value = key;
    option.textContent = NOTE_NAME_SYSTEMS[key].label;
    select.appendChild(option);
  }
  select.classList.toggle("d-none", select.options.length < 2);
}

// 音名のラベルの配置。常に符頭のすぐ近くに置く。
// 基本は符幹と反対側 (符幹が上向きの音は符頭の下、下向きの音は上、符幹のない音は上)。
// そこが歌詞などの文字と重なるとき (大譜表では、上段の歌詞が下段の音符の上に来る) だけ、符幹側へ逃がす。
// 符幹と重ならないよう、符幹側では符頭の中心から符幹と反対方向へずらす。和音は縦に積み重なるので、音符の左に置く。
//   spec = { text, head: { left, top, width, height }, stem: 'up' | 'down' | 'none', isChord }
//   座標は全てオーバーレイ内。obstacles は避ける文字の矩形
function collectTextObstacles(root, origin) {
  // <text> 要素の外接矩形は、入れ子の tspan などで実際の文字より大きくなる (Verovio のテンポ表記など) ので、
  // 文字列ごとの矩形 (Range) を使う。alphaTab は音符や休符などの記号も <text> (音楽記号フォントの私用領域の文字) で描くので、除く
  const obstacles = [];
  const range = document.createRange();
  const texts = root.querySelectorAll("svg text");
  for (let i = 0; i < texts.length; i++) {
    const walker = document.createTreeWalker(texts[i], NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) {
      const node = walker.currentNode;
      if (/^[\s\uE000-\uF8FF]*$/.test(node.nodeValue)) continue;
      range.selectNodeContents(node);
      const rects = range.getClientRects();
      for (let j = 0; j < rects.length; j++) {
        if (rects[j].width === 0 || rects[j].height === 0) continue;
        obstacles.push({
          left: rects[j].left - origin.left - 1,
          top: rects[j].top - origin.top - 1,
          right: rects[j].right - origin.left + 1,
          bottom: rects[j].bottom - origin.top + 1,
        });
      }
    }
  }
  return obstacles;
}

function hitsObstacle(box, obstacles) {
  for (let i = 0; i < obstacles.length; i++) {
    const o = obstacles[i];
    if (
      box.left < o.right && box.right > o.left && box.top < o.bottom &&
      box.bottom > o.top
    ) return true;
  }
  return false;
}

function createNoteNameLabels(specs, obstacles) {
  const fragment = document.createDocumentFragment();
  for (let i = 0; i < specs.length; i++) {
    const { text, head, stem, isChord } = specs[i];
    const fontSize = Math.max(8, Math.round(head.height * 1.15));
    const width = text.length * fontSize * 0.62;
    const centerX = head.left + head.width / 2;
    const label = document.createElement("span");
    label.className = "note-name";
    label.textContent = text;
    label.style.fontSize = fontSize + "px";
    if (isChord) {
      label.style.left = (head.left - 2) + "px";
      label.style.top = (head.top + head.height / 2) + "px";
      label.style.transform = "translate(-100%, -50%)";
      fragment.appendChild(label);
      continue;
    }
    // 置き場所の候補: above / below (符頭の真上・真下)。align: 符頭の中心を基準に、中央・右へ伸ばす・左へ伸ばす
    const place = (side, align) => {
      const x = align === "center"
        ? centerX - width / 2
        : align === "right"
        ? centerX
        : centerX - width;
      const y = side === "above"
        ? head.top - 1 - fontSize
        : head.top + head.height + 1;
      return {
        side,
        align,
        box: { left: x, right: x + width, top: y, bottom: y + fontSize },
      };
    };
    const preferred = place(stem === "up" ? "below" : "above", "center");
    let chosen = preferred;
    if (hitsObstacle(preferred.box, obstacles)) {
      // 符幹は、上向きなら符頭の右端、下向きなら左端にあるので、その反対方向へずらす
      const fallback = place(
        stem === "up" ? "above" : "below",
        stem === "up" ? "left" : stem === "down" ? "right" : "center",
      );
      if (!hitsObstacle(fallback.box, obstacles)) chosen = fallback;
    }
    label.style.left = centerX + "px";
    label.style.top =
      (chosen.side === "above" ? head.top - 1 : head.top + head.height + 1) +
      "px";
    const shiftX = chosen.align === "center"
      ? "-50%"
      : chosen.align === "right"
      ? "0"
      : "-100%";
    label.style.transform = `translate(${shiftX}, ${
      chosen.side === "above" ? "-100%" : "0"
    })`;
    fragment.appendChild(label);
  }
  return fragment;
}

// OSMDの音高: FundamentalNote (C=0 D=2 E=4 F=5 G=7 A=9 B=11)・Octave (C4 -> 1)・halfTone (C4 -> 48)
const STEP_OF_FUNDAMENTAL = { 0: 0, 2: 1, 4: 2, 5: 3, 7: 4, 9: 5, 11: 6 };

function pitchOfNote(note) {
  // 移調中は、OSMDが描く移調後の音高 (TransposedPitch)。0のときは前の移調の値が残っていることがあるので使わない
  const pitch = transposeSemitones !== 0 && note.TransposedPitch
    ? note.TransposedPitch
    : note.Pitch;
  const natural = pitch.FundamentalNote + (pitch.Octave + 3) * 12;
  return {
    step: STEP_OF_FUNDAMENTAL[pitch.FundamentalNote],
    alter: pitch.getHalfTone() - natural,
    octave: pitch.Octave + 3,
  };
}

// 音名は OSMD が描いた SVG の上に重ねるオーバーレイ (osmdCanvas 内) に描く。位置は描画済みの符頭から測る
const noteNameOverlay = document.createElement("div");
noteNameOverlay.className = "note-names";

function drawNoteNames() {
  if (!noteNameOverlay.isConnected) osmdContainer.appendChild(noteNameOverlay); // render() で消えることがある
  noteNameOverlay.textContent = "";
  if (!chkNoteNames.checked || stepNotes.length === 0) return;
  const system = NOTE_NAME_SYSTEMS[noteNameSystemSelect.value];
  const origin = osmdContainer.getBoundingClientRect();

  // 音符の SVG 要素 (和音は1つの要素に複数の符頭) ごとに音符をまとめる。リピートで同じ音符が何度も現れるので重複を除く
  const groups = new Map();
  for (let i = 0; i < stepNotes.length; i++) {
    for (let j = 0; j < stepNotes[i].length; j++) {
      const graphicalNote = osmd.EngravingRules.GNote(stepNotes[i][j]);
      const element = graphicalNote ? graphicalNote.getSVGGElement() : null;
      if (!element) continue;
      let notes = groups.get(element);
      if (!notes) {
        notes = new Set();
        groups.set(element, notes);
      }
      notes.add(stepNotes[i][j]);
    }
  }

  const specs = [];
  for (const [element, noteSet] of groups) {
    // VexFlowの符頭は音の高さ順に並ぶので、低い音 (画面の下) から順に対応させる
    const heads = Array.from(element.querySelectorAll(".vf-notehead"));
    heads.sort((a, b) =>
      b.getBoundingClientRect().top - a.getBoundingClientRect().top
    );
    const notes = Array.from(noteSet);
    notes.sort((a, b) => a.halfTone - b.halfTone);
    const count = Math.min(heads.length, notes.length);
    const stemElement = element.querySelector(".vf-stem");
    const stemRect = stemElement ? stemElement.getBoundingClientRect() : null;
    for (let i = 0; i < count; i++) {
      const rect = heads[i].getBoundingClientRect();
      const head = {
        left: rect.left - origin.left,
        top: rect.top - origin.top,
        width: rect.width,
        height: rect.height,
      };
      // 符幹の中心が符頭の中心より上なら上向き
      const stem = stemRect === null
        ? "none"
        : (stemRect.top + stemRect.bottom) / 2 - origin.top <
            head.top + head.height / 2
        ? "up"
        : "down";
      specs.push({
        text: system.format(pitchOfNote(notes[i])),
        head,
        stem,
        isChord: count > 1,
      });
    }
  }
  noteNameOverlay.appendChild(
    createNoteNameLabels(specs, collectTextObstacles(osmdContainer, origin)),
  );
}

// ---- 移調 ----
// 半音単位。表示は OSMD の TransposeCalculator (調号と綴りも移調後の調になる)、演奏は MIDI の音高を移して Midy に読み込み直す。
const TRANSPOSE_RANGE = 12;

function setupTransposeSelect(select) {
  for (
    let semitones = -TRANSPOSE_RANGE;
    semitones <= TRANSPOSE_RANGE;
    semitones++
  ) {
    const option = document.createElement("option");
    option.value = String(semitones);
    option.textContent = semitones > 0 ? `+${semitones}` : String(semitones);
    option.selected = semitones === 0;
    select.appendChild(option);
  }
}

// 演奏中・一時停止中でも位置を保って、MIDI を差し替える (再生中なら続けて再生する)
async function swapMidi(midiBytes) {
  const wasPlaying = midy.isPlaying;
  const wasActive = wasPlaying || midy.isPaused;
  const sec = positionSec;
  suppressStopReset = true;
  try {
    await stopPlayback();
    await midiPlayer.loadMIDI(midiBytes);
  } finally {
    suppressStopReset = false;
  }
  if (!wasActive) return;
  // start() は先頭から始まるので、位置を覚えておいて "started" 後に適用する
  pendingStartSec = sec;
  notesActive = true;
  if (wasPlaying) startPlayback();
}

async function changeTransposition(semitones) {
  transposeSemitones = semitones;
  if (!osmd || !osmd.Sheet) return;
  osmd.Sheet.Transpose = semitones;
  osmd.updateGraphic();
  rerenderScore();
  await swapMidi(buildAudio().midiBytes);
}

// ---- メトロノーム ----
// MIDI には拍を入れず、Web Audio でクリック音を予約して鳴らす。切り替えがすぐに効いて、演奏を止めずに済む。
// 拍の位置 (楽譜上の秒) は楽譜から作る。Midy の再生位置から、クリックを鳴らす AudioContext の時刻を求めて、少し先の分まで予約する。
// シーク・一時停止・速度変更・ループでは、予約済みのクリックを全て取り消して、予約し直す。
const METRONOME_GAIN = 0.7; // Midy のマスター音量に掛ける
const METRONOME_LOOKAHEAD_SEC = 1.5; // 非表示のタブでは定期処理が1秒程度に間引かれるので、それより先まで予約しておく
const METRONOME_INTERVAL_MS = 50;
let metronomeBeats = []; // { sec: 楽譜上の秒, accent: 小節の頭か } 時刻順
let metronomeOn = false;
let metronomeNext = 0; // 次に予約する拍
let metronomeBus = null; // 予約したクリックの出力先。作り直すと、予約済みのクリックを全て取り消せる
let metronomeTimer = 0;

// 1小節の拍の位置 (小節の先頭からの全音符単位)。拍子の分母が拍の単位で、6/8・9/8・12/8 は付点4分音符 (3つ分) を1拍にする。
// 弱起などで短い小節は、最後の拍が次の小節の頭に合うように後ろから数える。小節の頭の拍にだけアクセントを付ける
function measureBeatPositions(duration, numerator, denominator) {
  const compound = numerator % 3 === 0 && numerator >= 6 && denominator >= 8;
  const beatLength = (compound ? 3 : 1) / denominator;
  const fullLength = numerator / denominator;
  const positions = [];
  if (duration >= fullLength - 1e-6) {
    for (let position = 0; position < duration - 1e-9; position += beatLength) {
      positions.push({ position, accent: position === 0 });
    }
  } else {
    const count = Math.floor(duration / beatLength + 1e-6);
    for (let i = 0; i < count; i++) {
      positions.push({
        position: duration - (count - i) * beatLength,
        accent: false,
      });
    }
  }
  return positions;
}

function cancelMetronomeClicks() {
  if (metronomeBus) metronomeBus.disconnect();
  metronomeBus = audioContext.createGain();
  metronomeBus.gain.value = METRONOME_GAIN;
  // Midy のマスター音量を通すので、プレイヤーの音量・ミュートがクリックにも効く
  metronomeBus.connect(midy.masterVolume);
}

function playMetronomeClick(when, accent) {
  const context = audioContext;
  const oscillator = context.createOscillator();
  const envelope = context.createGain();
  oscillator.type = "triangle";
  oscillator.frequency.value = accent ? 1568 : 1046; // G6 (小節の頭) / C6
  envelope.gain.setValueAtTime(accent ? 1 : 0.6, when);
  envelope.gain.exponentialRampToValueAtTime(0.001, when + 0.06);
  oscillator.connect(envelope);
  envelope.connect(metronomeBus);
  oscillator.start(when);
  oscillator.stop(when + 0.07);
}

// 現在の再生位置から、次に予約する拍を決め直す
function resyncMetronome() {
  cancelMetronomeClicks();
  const now = midy.currentTime();
  let low = 0;
  let high = metronomeBeats.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (metronomeBeats[middle].sec < now - 0.001) low = middle + 1;
    else high = middle;
  }
  metronomeNext = low;
}

function scheduleMetronome() {
  if (!midy.isPlaying) return;
  const audioNow = audioContext.currentTime;
  const midyNow = typeof midy.internalTime === "function"
    ? midy.internalTime()
    : midy.currentTime() / (midy.tempo || 1) + (midy.startDelay || 0);
  while (metronomeNext < metronomeBeats.length) {
    const beat = metronomeBeats[metronomeNext];
    // internal timeline: note at position t sounds at t/tempo + startDelay
    const when = audioNow + (beat.sec / midy.tempo + midy.startDelay - midyNow);
    if (when > audioNow + METRONOME_LOOKAHEAD_SEC) break;
    if (when >= audioNow) playMetronomeClick(when, beat.accent);
    metronomeNext++;
  }
}

function startMetronomeTimer() {
  if (metronomeTimer !== 0) return;
  resyncMetronome();
  metronomeTimer = setInterval(scheduleMetronome, METRONOME_INTERVAL_MS);
}

function stopMetronomeTimer() {
  clearInterval(metronomeTimer);
  metronomeTimer = 0;
  if (metronomeBus) cancelMetronomeClicks();
}

function setMetronome(on) {
  metronomeOn = on;
  const btn = document.getElementById("btnMetronome");
  if (btn) {
    btn.classList.toggle("text-primary", metronomeOn);
    btn.setAttribute("aria-pressed", metronomeOn ? "true" : "false");
  }
  if (on && midy.isPlaying) startMetronomeTimer();
  else stopMetronomeTimer();
}

function bindMetronomeEvents(midy) {
  const restart = () => {
    if (!metronomeOn) return;
    stopMetronomeTimer();
    startMetronomeTimer();
  };
  midy.addEventListener("started", restart);
  midy.addEventListener("resumed", restart);
  midy.addEventListener("seeked", () => {
    if (metronomeOn && metronomeTimer !== 0) resyncMetronome();
  });
  midy.addEventListener("looped", () => {
    if (metronomeOn && metronomeTimer !== 0) resyncMetronome();
  });
  // 速度が変わると、予約済みのクリックの時刻がずれる
  midy.addEventListener("tempoChanged", () => {
    if (metronomeOn && metronomeTimer !== 0) resyncMetronome();
  });
  for (const type of ["paused", "stopped", "ended"]) {
    midy.addEventListener(type, stopMetronomeTimer);
  }
}

// ---- 印刷 ----
// 表示している楽譜 (楽器の絞り込み・移調・歌詞・音名・ズームの設定をそのまま反映) を、A4縦のページに分けて印刷する。
// 印刷幅に合わせて楽譜を組み直し (段の折り返しが変わる)、段の切れ目でページを分けて印刷用の領域に並べてから、印刷ダイアログを開く。
// 画面の表示をそのまま複製して切り分けるので、音名や歌詞もそのまま印刷される。カーソルや演奏中の色は含めない。
const PRINT_WIDTH_PX = 703; // A4縦から余白12mmずつを引いた幅 (96dpi)
const PRINT_HEIGHT_PX = 1030; // 同じく高さ
const PRINT_LABEL_PAD = 14; // 段の上にはみ出す音名などのための余白
const printRoot = document.createElement("div");
printRoot.id = "printRoot";
document.body.appendChild(printRoot);
let printing = false;

// source (表示中の楽譜の要素) を複製して、段の切れ目でページに分ける。systems は source 内での各段の { top, bottom }
// (歌詞を含む)。contentLeft は source 内での楽譜の左端、cleanCopy は複製から印刷に要らないもの (カーソルなど) を取り除く関数
function paginateForPrint(source, systems, contentLeft, cleanCopy) {
  // 段と段の境目: 前の段の下端 (歌詞まで) と次の段の上端 (音名などのはみ出し分まで) の隙間の真ん中。隙間がなければ前の段の下端
  const tops = [0];
  for (let i = 1; i < systems.length; i++) {
    const gapStart = systems[i - 1].bottom;
    const gapEnd = systems[i].top - PRINT_LABEL_PAD;
    tops.push(gapStart <= gapEnd ? (gapStart + gapEnd) / 2 : gapStart);
  }
  const starts = [0];
  let pageStart = 0;
  for (let i = 1; i < tops.length; i++) {
    const end = i + 1 < tops.length ? tops[i + 1] : source.offsetHeight;
    if (end - pageStart > PRINT_HEIGHT_PX && tops[i] > pageStart) {
      starts.push(tops[i]);
      pageStart = tops[i];
    }
  }
  const fragment = document.createDocumentFragment();
  for (let i = 0; i < starts.length; i++) {
    const end = i + 1 < starts.length ? starts[i + 1] : source.offsetHeight;
    const page = document.createElement("div");
    page.className = "print-page";
    page.style.cssText =
      `position:relative;overflow:hidden;background:#fff;width:${PRINT_WIDTH_PX}px;height:${
        Math.min(end - starts[i], PRINT_HEIGHT_PX)
      }px;`;
    const copy = source.cloneNode(true);
    copy.removeAttribute("id");
    copy.style.cssText +=
      `;position:absolute;margin:0;left:${-contentLeft}px;top:${-starts[
        i
      ]}px;width:${source.offsetWidth}px;height:${source.offsetHeight}px;`;
    cleanCopy(copy);
    // ページの外にある音名は、overflow で隠しても印刷にはみ出すことがあるので、複製から取り除いておく
    const labels = copy.querySelectorAll(".note-name");
    for (let j = 0; j < labels.length; j++) {
      const y = parseFloat(labels[j].style.top);
      if (y < starts[i] - 8 || y > end + 8) labels[j].remove();
    }
    page.appendChild(copy);
    fragment.appendChild(page);
  }
  return fragment;
}

function startPrint(pages, restore) {
  printRoot.textContent = "";
  printRoot.appendChild(pages);
  document.body.classList.add("printing");
  globalThis.addEventListener("afterprint", () => {
    document.body.classList.remove("printing");
    printRoot.textContent = "";
    restore();
    printing = false;
  }, { once: true });
  globalThis.print();
}

function removeAll(root, selector) {
  const elements = root.querySelectorAll(selector);
  for (let i = 0; i < elements.length; i++) elements[i].remove();
}

function printScore() {
  if (printing || !osmd || stepTimes.length === 0) return;
  printing = true;
  const savedWidth = osmdContainer.style.width;
  const savedMaxWidth = osmdContainer.style.maxWidth;
  // A4 印刷幅に合わせて再描画。はみ出す場合はズームを落として幅に収める
  osmdContainer.style.width = PRINT_WIDTH_PX + "px";
  osmdContainer.style.maxWidth = PRINT_WIDTH_PX + "px";
  let printZoom = currentZoom;
  osmd.zoom = printZoom;
  renderSheet();
  let svgEl = osmdContainer.querySelector("svg");
  let svgRect = svgEl.getBoundingClientRect();
  if (svgRect.width > PRINT_WIDTH_PX + 0.5) {
    printZoom = currentZoom * (PRINT_WIDTH_PX / svgRect.width) * 0.98;
    osmd.zoom = printZoom;
    renderSheet();
    svgEl = osmdContainer.querySelector("svg");
    svgRect = svgEl.getBoundingClientRect();
  }
  // 印刷レイアウトに合わせて音名を付け直す (演奏中の色は付けない)
  drawNoteNames();
  clearNoteColors();
  const origin = osmdContainer.getBoundingClientRect();
  // 各段の上端: OSMDの座標 (単位は五線の間隔の10倍 = 10px x ズーム) から
  const systems = osmd.GraphicSheet.MusicPages[0].MusicSystems;
  const tops = [];
  for (let i = 0; i < systems.length; i++) {
    const shape = systems[i].PositionAndShape;
    const base = svgRect.top - origin.top +
      shape.AbsolutePosition.y * 10 * printZoom;
    tops.push({
      top: base + shape.BorderTop * 10 * printZoom,
      bottom: base + shape.BorderBottom * 10 * printZoom,
    });
  }
  const pages = paginateForPrint(
    osmdContainer,
    tops,
    svgRect.left - origin.left,
    (copy) => removeAll(copy, 'img[id^="cursorImg"]'),
  );
  startPrint(pages, () => {
    osmdContainer.style.width = savedWidth;
    osmdContainer.style.maxWidth = savedMaxWidth;
    osmd.zoom = currentZoom;
    rerenderScore();
  });
}

// OSMDは print-object="no" の楽器名を描かず、part-name が空だと "Instr. P1" になる。
// 補った名前で上書きして、必ず描画されるようにする
function applyPartNames(xmlText) {
  const names = readPartNames(xmlText);
  const instruments = osmd.sheet.Instruments;
  for (let i = 0; i < instruments.length; i++) {
    const instrument = instruments[i];
    const given = names[i] ?? { name: "", abbreviation: "" };
    let name = given.name;
    if (!name) {
      // OSMD自身が読んだ名前 ("Instr. P1" は既定値なので除く) -> サブ楽器名 -> MIDIプログラム名
      const own = instrument.Name && !/^Instr\. /.test(instrument.Name)
        ? instrument.Name
        : "";
      const sub = instrument.SubInstruments.length > 0
        ? instrument.SubInstruments[0].name
        : "";
      name = own || sub || GM_PROGRAM_NAMES[instrument.MidiInstrumentId] ||
        `Part ${i + 1}`;
    }
    instrument.Name = name;
    instrument.NameLabel.text = name;
    instrument.NameLabel.print = true;
    if (given.abbreviation) instrument.PartAbbreviation = given.abbreviation;
  }
}

// ---- 表示する楽器の選択 ----
// 表示だけを切り替える。演奏は常に全楽器 (MIDIは全楽器から作ってあり、Midyには再ロードしない)
function updateTrackLabel() {
  const instruments = osmd.sheet.Instruments;
  let shown = 0;
  for (let i = 0; i < instruments.length; i++) {
    if (instruments[i].Visible) shown++;
  }
  tracksLabel.textContent = shown === instruments.length
    ? `${msg("tracks")} (${shown})`
    : `${msg("tracks")} (${shown}/${instruments.length})`;
  // 最後の1つは外せない
  const boxes = trackList.querySelectorAll("input[type=checkbox]");
  for (let i = 0; i < boxes.length; i++) {
    boxes[i].disabled = shown === 1 && boxes[i].checked;
  }
}

function applyTrackSelection() {
  const instruments = osmd.sheet.Instruments;
  const boxes = trackList.querySelectorAll("input[type=checkbox]");
  let shown = 0;
  for (let i = 0; i < boxes.length; i++) if (boxes[i].checked) shown++;
  if (shown === 0) return;
  for (let i = 0; i < boxes.length; i++) {
    instruments[Number(boxes[i].dataset.index)].Visible = boxes[i].checked;
  }
  updateTrackLabel();
  rerenderScore(true);
}

function buildTrackSelector() {
  trackList.textContent = "";
  const instruments = osmd.sheet.Instruments;
  for (let i = 0; i < instruments.length; i++) {
    const item = document.createElement("div");
    item.className = "form-check";
    const box = document.createElement("input");
    box.type = "checkbox";
    box.id = `trackCheck${i}`;
    box.className = "form-check-input";
    box.checked = instruments[i].Visible;
    box.dataset.index = String(i);
    box.addEventListener("change", applyTrackSelection);
    const label = document.createElement("label");
    label.className = "form-check-label";
    label.htmlFor = box.id;
    label.textContent = instruments[i].Name || `Part ${i + 1}`;
    item.append(box, label);
    trackList.appendChild(item);
  }
  updateTrackLabel();
}

// ---- 再生 ----
// 再生・一時停止・音量・ループ・速度・時間・シークバーは、@marmooo/midi-player の <midi-player> のもの。
// プレイヤーの部品と並びは defaultLayout() のまま、見た目は marmooo/timidy と同じ (applyTheme で Bootstrap の小さなクラスだけ足す)。
// その後から、メトロノームのボタンと、楽譜のカーソルを再生位置に合わせるイベントを足す。
// SoundFont は、ライブラリの既定 (曲で使う楽器だけを取ってくる、分割した GeneralUser GS) から始めて、ボタンで変えられる。
const SOUNDFONT_LIBRARY_URL = "https://soundfonts.pages.dev";

// このページの CSS (Bootstrap) を、プレイヤーの Shadow DOM の中にも適用するための CSSStyleSheet
function getGlobalCSS() {
  const sheet = new CSSStyleSheet();
  let css = "";
  for (const styleSheet of document.styleSheets) {
    try {
      for (const rule of styleSheet.cssRules) css += rule.cssText;
    } catch {
      /* crossorigin の指定が無い別のサイトの CSS は読めないので、飛ばす */
    }
  }
  sheet.replaceSync(css);
  return sheet;
}

function setupPlayer() {
  midiPlayer = new MIDIPlayer(midy);
  midiPlayer.defaultLayout();
  addMetronomeButton();
  addSoundFontButton();
  // applyTheme() は、レイアウトを作ってから呼ぶ。midi-player-btn は、足したメトロノームと SoundFont のボタンにも付いている
  midiPlayer.applyTheme(getGlobalCSS(), {
    "midi-player-btn": "btn bg-light-subtle p-1",
    "midi-player-text": "p-1",
    "midi-player-range": "form-range",
  });
  playerRoot.appendChild(midiPlayer.root);
  bindPlayerSeekBar();
}

// メトロノームのボタンを、defaultLayout() の行の右端に足す。ON のときだけ、アイコンの色を変える
// メトロノーム・SoundFont は light DOM の #btnMetronome / #btnSoundFont（icons.svg を <use>）
function addMetronomeButton() {
  const btn = document.getElementById("btnMetronome");
  if (!btn) return;
  btn.onclick = () => setMetronome(!metronomeOn);
}

function addSoundFontButton() {
  // HTML の data-bs-toggle / data-bs-target でモーダルを開く。追加の配線は不要。
  // 初回表示時に一覧を取る処理は、モーダルの show イベント側で行う。
}

// 一覧は、モーダルを最初に開いたときに取ってくる
let soundFontListLoaded = false;

async function loadSoundFontList() {
  if (soundFontListLoaded) return;
  try {
    const response = await fetch(`${SOUNDFONT_LIBRARY_URL}/list.json`);
    if (!response.ok) {
      throw new Error(`HTTP ${response.status} ${response.statusText}`);
    }
    const list = await response.json();
    soundFontList.replaceChildren();
    for (let i = 0; i < list.length; i++) {
      soundFontList.append(buildSoundFontItem(list[i]));
    }
    soundFontListLoaded = true;
  } catch (err) {
    console.error("Failed to load the SoundFont list:", err);
    soundFontList.textContent = msg("soundFontListFailed");
  }
}

// ラジオボタン 1 つ分: 名前 (ライセンス)。いま使っている SoundFont に印を付ける
function buildSoundFontItem(soundFont) {
  const item = document.createElement("div");
  item.className = "form-check";
  const label = document.createElement("label");
  label.className = "form-check-label";
  const radio = document.createElement("input");
  radio.className = "form-check-input";
  radio.type = "radio";
  radio.name = "soundFont";
  radio.value = soundFont.name;
  radio.checked =
    midiPlayer.soundFontURL === `${SOUNDFONT_LIBRARY_URL}/${soundFont.name}`;
  label.append(radio, ` ${soundFont.name} (`);
  if (soundFont.license.startsWith("http")) {
    const link = document.createElement("a");
    link.href = soundFont.license;
    link.target = "_blank";
    link.rel = "noopener";
    link.textContent = "custom";
    label.append(link);
  } else {
    label.append(soundFont.license);
  }
  label.append(")");
  item.append(label);
  return item;
}

// SoundFont を替える。Midy は読み込み済みの音色を覚えていて、同じ楽器は読み込み直さない。
// 読み込み済みのものをいったん忘れさせてから、新しい SoundFont の音色を、いまの曲の分だけ取ってくる
async function changeSoundFont(name) {
  midiPlayer.soundFontURL = `${SOUNDFONT_LIBRARY_URL}/${name}`;
  // まだ曲を読み込んでいなければ、次に曲を読み込むときから新しい SoundFont になる
  if (!midy.instruments) return;
  // 鳴っている音は、入れ替える音色を使っているので、先に止める
  if (midy.isPlaying || midy.isPaused) await stopPlayback();
  loadingOverlay.classList.remove("d-none", "opacity-0");
  loadingTitle.textContent = msg("loadingSound");
  loadingDetail.textContent = msg("loadingSoundDetail");
  loadingProgress.style.width = "90%";
  midy.soundFonts = [];
  for (let i = 0; i < midy.soundFontTable.length; i++) {
    midy.soundFontTable[i] = [];
  }
  try {
    await midy.loadSoundFont(midiPlayer.getSoundFontPaths());
  } catch (err) {
    // 再生を始めるときに、ライブラリがもう一度取りに行く
    console.error("Failed to load the SoundFont:", err);
    showNotice("danger", msg("soundFontFailed"), [
      midiPlayer.soundFontURL,
      err.message,
    ]);
  } finally {
    loadingOverlay.classList.add("d-none");
  }
}

// シークバーはライブラリが Midy をシークする。楽譜のカーソルは、ここで合わせる
function bindPlayerSeekBar() {
  // midi-player のシークバーは position（元テンポ秒）基準
  midiPlayer.seekBarNode.addEventListener("input", () => {
    const end = midy.totalTime > 0 ? midy.totalTime : totalSec;
    const sec = Math.min(
      Math.max(midiPlayer.seekBarNode.value * end, 0),
      totalSec,
    );
    // 停止中は、シークした位置から次の再生を始める
    if (!midy.isPlaying && !midy.isPaused) pendingStartSec = sec;
    notesActive = true;
    showPosition(sec);
  });
}

// プレイヤーの時間とシークバーを、楽譜上の位置 (元のテンポでの秒) に合わせる。再生中はライブラリが更新するので、止まっているときに使う
function showPlayerPosition(sec) {
  midiPlayer.currTimeNode.textContent = midiPlayer.formatTime(sec);
  const end = midy.totalTime > 0 ? midy.totalTime : totalSec;
  midiPlayer.seekBarNode.value = end > 0 ? sec / end : 0;
}

function showPosition(sec) {
  positionSec = sec;
  moveCursorsTo(stepAtTime(sec));
  applySmoothCursor(sec);
}

function tick() {
  animFrameId = 0;
  if (!midy.isPlaying) return;
  if (!seekPending) {
    // midy.currentTime() = 元テンポでの再生位置秒（startDelay / tempo 済み）
    const sec = midy.currentTime();
    showPosition(Math.min(Math.max(sec, 0), totalSec));
  }
  animFrameId = requestAnimationFrame(tick);
}

function startTicking() {
  if (animFrameId === 0) animFrameId = requestAnimationFrame(tick);
}

function resetPlayback() {
  seekPending = false;
  pendingStartSec = 0;
  isStarting = false;
  notesActive = false;
  showPosition(0);
  showPlayerPosition(0);
  clearNoteColors();
  osmdViewport.scrollTo({ top: 0, behavior: "smooth" });
}

function seekToSec(targetSec) {
  // Midyは曲末より後へのシークで先頭に戻ってしまうので、終端の少し手前までに制限する
  const sec = Math.min(Math.max(targetSec, 0), Math.max(0, totalSec - 0.1));
  if (midy.isPlaying) {
    seekPending = true;
    midy.seekTo(sec);
  } else if (midy.isPaused) {
    midy.seekTo(sec);
  } else {
    // start() は必ず先頭から始まるので、位置を覚えておいて "started" 後に適用する
    pendingStartSec = sec;
  }
  notesActive = true;
  showPosition(sec);
  if (!midy.isPlaying) showPlayerPosition(sec);
}

// 停止中なら先頭から (seekToSec で位置を決めてあればそこから)、一時停止中なら続きから再生する。プレイヤーのボタンの表示も切り替わる
function startPlayback() {
  if (isStarting) return;
  isStarting = true;
  // handlePlay / handleResume は曲が終わる (または一時停止する) まで戻らないので、await しない
  const promise = midy.isPaused
    ? midiPlayer.handleResume()
    : midiPlayer.handlePlay();
  promise.finally(() => {
    isStarting = false;
  });
}

// ライブラリの handleStop は、一時停止中だと何もしない。一時停止中は Midy を止めて、ボタンの表示を再生に戻す
async function stopPlayback() {
  if (midy.isPlaying) {
    await midiPlayer.handleStop();
  } else if (midy.isPaused) {
    await midy.stop();
    midiPlayer.playNode.style.display = "initial";
    midiPlayer.pauseNode.style.display = "none";
    midiPlayer.resumeNode.style.display = "none";
  } else {
    resetPlayback();
  }
}

function bindMidyEvents() {
  midy.addEventListener("started", () => {
    isStarting = false;
    notesActive = true;
    updateNoteColors();
    if (pendingStartSec > 0) {
      const sec = pendingStartSec;
      pendingStartSec = 0;
      seekPending = true;
      midy.seekTo(sec);
    }
    startTicking();
  });
  midy.addEventListener("resumed", () => {
    isStarting = false;
    notesActive = true;
    updateNoteColors();
    startTicking();
  });
  midy.addEventListener("paused", () => {
    seekPending = false;
    // midy.pause() が startDelay を除いた位置を保存するようになったので再 seek 不要
  });
  midy.addEventListener("seeked", () => {
    seekPending = false;
  });
  midy.addEventListener("stopped", () => {
    if (!suppressStopReset) resetPlayback();
  });
  bindMetronomeEvents(midy);
  midy.addEventListener("ended", resetPlayback);
}

// OSMD & Midy 初期化
async function initApp() {
  loadingOverlay.classList.remove("d-none", "opacity-0");
  loadingProgress.style.width = "15%";

  // 1. AudioContext
  const AudioContextClass = globalThis.AudioContext ||
    globalThis.webkitAudioContext;
  audioContext = new AudioContextClass();
  if (audioContext.state === "running") {
    await audioContext.suspend();
  }

  // 2. Midy とプレイヤー (SoundFont は、ライブラリの既定を使う)
  midy = new Midy(audioContext);
  midy.cacheMode = "chunk";
  setupPlayer();
  bindMidyEvents();
  loadingProgress.style.width = "35%";

  // 3. OpenSheetMusicDisplay (OSMD) の初期化
  osmd = new OpenSheetMusicDisplay(osmdContainer, {
    autoResize: false, // render() でカーソルが作り直されるので、リサイズは自前で処理する
    drawTitle: true,
    drawComposer: true,
    drawCredits: true,
    followCursor: false, // OSMD の追従は scrollIntoView でページ全体まで動かし、footer が見えてしまう。自前で追従する (followCursorInViewport)
    backend: "svg",
    drawingParameters: "compacttight",
    drawPartNames: true, // 楽器名 (compacttight は既定で非表示にする)
    drawPartAbbreviations: true,
    cursorsOptions: [{ ...MEASURE_CURSOR_OPTIONS }, {
      ...NOTE_CURSOR_OPTIONS.thin,
    }],
    // HEADER_FONT.defaultFontFamily が指定されていれば共通フォントに使う
    ...(HEADER_FONT.defaultFontFamily
      ? { defaultFontFamily: HEADER_FONT.defaultFontFamily }
      : {}),
  });
  osmd.TransposeCalculator = new TransposeCalculator(); // 移調に必要

  // 初期の楽譜 (?q= で渡されたもの、無ければサンプル)
  await loadInitialScore();
}

// 楽譜とMIDIの読み込み

async function loadScoreData(xmlText, titleName) {
  loadingOverlay.classList.remove("d-none", "opacity-0");
  loadingTitle.textContent = msg("generating");
  loadingDetail.textContent = titleName
    ? msg("loadingTitleNamed", { title: titleName })
    : msg("parsing");
  loadingProgress.style.width = "80%";

  try {
    if (midy.isPlaying || midy.isPaused) await stopPlayback();

    // 1. OSMDにMusicXMLをロードしてレンダリング
    await osmd.load(xmlText);
    applyPartNames(xmlText);
    // 歌詞のないMusicXMLではチェックボックスを無効にする。オン/オフの設定は楽譜を切り替えても保つ
    const hasLyrics = /<lyric[\s>]/.test(xmlText);
    chkLyrics.disabled = !hasLyrics;
    lyricsLabel.classList.toggle("opacity-50", !hasLyrics);
    lyricsLabel.title = hasLyrics ? msg("showLyrics") : msg("noLyrics");
    osmd.EngravingRules.RenderLyrics = chkLyrics.checked;
    applyHeaderLayout();
    if (transposeSemitones !== 0) {
      osmd.Sheet.Transpose = transposeSemitones;
      osmd.updateGraphic();
    }
    osmd.zoom = currentZoom;
    renderSheet();
    setupCursors();

    // 2. OSMDのイテレータから、MIDI (全楽器) とカーソルのタイムライン (表示楽器) を生成
    const playback = buildAudio();
    totalSec = playback.totalSec;
    buildCursorSteps();
    computeStepLayout();
    calibrateCursorOffset();
    buildTrackSelector();

    // 3. MIDI を Midy に読み込み、この曲で使う楽器の音色 (SoundFont) を取ってくる
    await midiPlayer.loadMIDI(playback.midiBytes);
    loadingTitle.textContent = msg("loadingSound");
    loadingDetail.textContent = msg("loadingSoundDetail");
    loadingProgress.style.width = "90%";
    try {
      await midy.loadSoundFont(midiPlayer.getSoundFontPaths());
    } catch (err) {
      // 再生を始めるときに、ライブラリがもう一度取りに行く
      console.error("Failed to preload SoundFont:", err);
    }
    resetPlayback();

    loadingProgress.style.width = "100%";
    loadingOverlay.classList.add("opacity-0");
    setTimeout(() => loadingOverlay.classList.add("d-none"), 150);
  } catch (err) {
    console.error("Failed to load score or MIDI:", err);
    alert(msg("loadFailed", { message: err.message }));
    loadingOverlay.classList.add("d-none");
  }
}

// ---- ?q=<楽譜のURL> ----
// 楽譜のURLを ?q= で渡されたら、サンプルの代わりにそれを初期状態で開く (取得は <head> で始めている)
const SUPPORTED_TEXT = "MusicXML (.musicxml / .xml / .mxl)";
let openScoreFile = null; // ファイルを開く処理 (イベントの設定のときに入る)

// Bootstrap の alert で知らせる。文字は textContent で入れるので、URL に何が入っていても HTML として解釈されない
function showNotice(type, title, lines) {
  const box = document.createElement("div");
  box.className = `alert alert-${type} alert-dismissible fade show shadow mb-2`;
  box.setAttribute("role", "alert");
  const heading = document.createElement("div");
  heading.className = "fw-bold";
  heading.textContent = title;
  box.append(heading);
  for (let i = 0; i < lines.length; i++) {
    const line = document.createElement("div");
    line.className = "small text-break";
    line.textContent = lines[i];
    box.append(line);
  }
  const close = document.createElement("button");
  close.type = "button";
  close.className = "btn-close";
  close.setAttribute("aria-label", msg("close"));
  close.addEventListener("click", () => Alert.getOrCreateInstance(box).close());
  box.append(close);
  document.getElementById("alertArea").append(box);
}

// URL の最後の名前 (無ければ score)
function urlLastName(url) {
  try {
    return decodeURIComponent(
      new URL(url, location.href).pathname.split("/").pop() || "",
    ) || "score";
  } catch (_err) {
    return "score";
  }
}

// 開けなかった理由を alert で知らせる
function showUnsupported(request, response, reason) {
  const lines = [
    request.url,
    msg("supportedFormats", { formats: SUPPORTED_TEXT }),
    `Content-Type: ${response.headers.get("content-type") || msg("none")}`,
  ];
  if (reason) lines.push(msg("detail", { reason }));
  showNotice("warning", msg("unsupportedFormat"), lines);
}

// ---- .mxl (圧縮 MusicXML = ZIP) ----
const CONTAINER_PATH = "META-INF/container.xml";

// ZIP の中のファイル名の一覧 (展開はしない)
function listZipNames(bytes) {
  const names = [];
  unzipSync(bytes, {
    filter: (file) => {
      names.push(file.name);
      return false;
    },
  });
  return names;
}

// MusicXML の文字列を取り出す。container.xml の rootfile を優先し、無ければ META-INF 以外の最初の .xml
function extractMusicXml(bytes) {
  const names = listZipNames(bytes);

  let rootFilePath = null;
  if (names.includes(CONTAINER_PATH)) {
    const container = unzipSync(bytes, {
      filter: (file) => file.name === CONTAINER_PATH,
    });
    const doc = new DOMParser().parseFromString(
      strFromU8(container[CONTAINER_PATH]),
      "application/xml",
    );
    const rootfile = doc.querySelector("rootfile");
    if (rootfile) rootFilePath = rootfile.getAttribute("full-path");
  }

  if (!rootFilePath || !names.includes(rootFilePath)) {
    rootFilePath = null;
    for (let i = 0; i < names.length; i++) {
      if (names[i].endsWith(".xml") && !names[i].startsWith("META-INF")) {
        rootFilePath = names[i];
        break;
      }
    }
  }
  if (!rootFilePath) {
    throw new Error(msg("mxlNoXml"));
  }

  const files = unzipSync(bytes, {
    filter: (file) => file.name === rootFilePath,
  });
  return strFromU8(files[rootFilePath]);
}

// 取得した中身が、この画面で開ける楽譜 (MusicXML) か。開けるなら拡張子 ('mxl' | 'musicxml')、開けなければ null。
// URL に拡張子が無いこともあるので、拡張子ではなく中身で調べる
function detectScoreFormat(bytes) {
  if (bytes.length >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4b) { // ZIP: MusicXML の圧縮形式なら META-INF/container.xml がある
    try {
      return listZipNames(bytes).includes(CONTAINER_PATH) ? "mxl" : null;
    } catch (_err) {
      return null;
    }
  }
  const head = new TextDecoder().decode(bytes.subarray(0, 8000));
  return /<(?:score-partwise|score-timewise)[\s>]/.test(head)
    ? "musicxml"
    : null;
}

// 開く処理はファイルの拡張子で読み方を決めるので、URL の名前に、判定した拡張子を付ける
function scoreFileName(url, format) {
  return `${urlLastName(url).replace(/\.[^.]*$/, "") || "score"}.${format}`;
}

async function openQueryScore(bytes, request, response) {
  const format = detectScoreFormat(bytes);
  if (!format) {
    showUnsupported(request, response);
    return false;
  }
  await openScoreFile(new File([bytes], scoreFileName(request.url, format)));
  return true;
}

// ?q= の楽譜を取得して開く。開けたら true。開けないときは理由を alert で知らせて false
async function loadScoreFromQuery() {
  const request = scoreRequest;
  let response;
  try {
    response = await request.promise;
  } catch (_err) {
    showNotice("danger", msg("fetchFailed"), [
      request.url,
      msg("fetchFailedHint"),
    ]);
    return false;
  }
  if (!response.ok) {
    showNotice("danger", msg("fetchFailed"), [
      request.url,
      `HTTP ${response.status} ${response.statusText}`,
    ]);
    return false;
  }
  const bytes = new Uint8Array(await response.arrayBuffer());
  return await openQueryScore(bytes, request, response);
}

// 初期状態の楽譜。?q= で渡されたものがあればそれを、無い (開けない) ときはサンプルを開く
async function loadInitialScore() {
  if (scoreRequest && await loadScoreFromQuery()) return;
  await loadSampleScore();
}

// 最初に開く曲を、外部ファイルから読む
async function loadSampleScore() {
  try {
    const response = await fetch(SAMPLE_URL);
    if (!response.ok) {
      throw new Error(`HTTP ${response.status} ${response.statusText}`);
    }
    await loadScoreData(await response.text(), SAMPLE_TITLE);
  } catch (err) {
    console.error("Failed to load the sample score:", err);
    loadingOverlay.classList.add("d-none");
    showNotice("danger", msg("sampleFailed"), [
      decodeURI(SAMPLE_URL.pathname),
      err.message,
    ]);
  }
}

function changeLang() {
  const langObj = document.getElementById("lang");
  const lang = langObj.options[langObj.selectedIndex].value;
  location.href = `/osmd-player/${lang}/`;
}

// イベントリスナー設定
function setupEventListeners() {
  // 言語の切り替え
  langSelect.addEventListener("change", changeLang);

  // SoundFont の切り替え: 選んだらモーダルを閉じて (読み込み中の表示が見える)、音源を替える
  soundFontModalElement.addEventListener("show.bs.modal", loadSoundFontList);
  soundFontList.addEventListener("change", (event) => {
    soundFontModal.hide();
    changeSoundFont(event.target.value);
  });
  const closeButtons = soundFontModalElement.querySelectorAll(
    "button.btn-close, .modal-footer button",
  );
  for (let i = 0; i < closeButtons.length; i++) {
    closeButtons[i].addEventListener("click", () => soundFontModal.hide());
  }

  // 音符をクリックしたら、そこから再生する (停止中・一時停止中・再生中のどれでも)
  osmdContainer.addEventListener("click", (event) => {
    if (stepTimes.length === 0) return;
    let step;
    let element = event.target;
    while (element && element !== osmdContainer && step === undefined) {
      step = noteSteps.get(element);
      element = element.parentNode;
    }
    if (step === undefined) {
      // 白抜きの符頭 (2分音符・全音符) は輪郭以外のクリックを拾わないので、
      // クリック位置を含む符頭のうち最も近い音符にする
      let bestDistance = Infinity;
      for (const [noteElement, noteStep] of noteSteps) {
        const rect = (noteElement.querySelector(".vf-notehead") ?? noteElement)
          .getBoundingClientRect();
        if (event.clientX < rect.left - 4 || event.clientX > rect.right + 4) {
          continue;
        }
        if (event.clientY < rect.top - 4 || event.clientY > rect.bottom + 4) {
          continue;
        }
        const distance = Math.hypot(
          event.clientX - (rect.left + rect.width / 2),
          event.clientY - (rect.top + rect.height / 2),
        );
        if (distance < bestDistance) {
          step = noteStep;
          bestDistance = distance;
        }
      }
    }
    if (step === undefined) return;
    seekToSec(stepTimes[step]);
    if (!midy.isPlaying) startPlayback();
  });

  btnShowAllTracks.addEventListener("click", () => {
    const boxes = trackList.querySelectorAll("input[type=checkbox]");
    for (let i = 0; i < boxes.length; i++) boxes[i].checked = true;
    applyTrackSelection();
  });

  // カーソル表示設定
  const refreshCursors = () => {
    applyCursorSettings();
    updateNoteColors();
    applySmoothCursor(positionSec);
  };
  chkMeasure.addEventListener("change", refreshCursors);
  chkNotes.addEventListener("change", refreshCursors);
  chkCursor.addEventListener("change", refreshCursors);
  // 歌詞は描画に含まれるので、再レンダリングする (位置はそのまま復元される)
  setupNoteNameSystems(noteNameSystemSelect);
  btnPrint.addEventListener("click", printScore);
  setupTransposeSelect(transposeSelect);
  transposeSelect.addEventListener(
    "change",
    () => changeTransposition(parseInt(transposeSelect.value, 10)),
  );
  chkNoteNames.addEventListener("change", drawNoteNames);
  noteNameSystemSelect.addEventListener("change", drawNoteNames);
  chkLyrics.addEventListener("change", () => {
    osmd.EngravingRules.RenderLyrics = chkLyrics.checked;
    rerenderScore();
  });
  cursorStyle.addEventListener("change", refreshCursors);

  // ウィンドウ幅の変化に合わせて再レンダリング (autoResize を使わず自前で処理)
  let resizeTimer = 0;
  let lastWidth = osmdViewport.clientWidth;
  new ResizeObserver(() => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => {
      const width = osmdViewport.clientWidth;
      if (!osmd || stepTimes.length === 0 || Math.abs(width - lastWidth) <= 8) {
        return;
      }
      lastWidth = width;
      rerenderScore();
    }, 250);
  }).observe(osmdViewport);

  // ズーム操作
  btnZoomIn.addEventListener("click", () => {
    if (currentZoom < 2.0 && osmd) {
      currentZoom = Math.min(2.0, Math.round((currentZoom + 0.1) * 10) / 10);
      applyZoom();
    }
  });

  btnZoomOut.addEventListener("click", () => {
    if (currentZoom > 0.5 && osmd) {
      currentZoom = Math.max(0.5, Math.round((currentZoom - 0.1) * 10) / 10);
      applyZoom();
    }
  });

  function applyZoom() {
    zoomLevelLabel.textContent = `${Math.round(currentZoom * 100)}%`;
    rerenderScore();
  }

  const btnLayoutPage = document.querySelector("#btnLayoutPage");
  const btnLayoutHorizontal = document.querySelector("#btnLayoutHorizontal");
  if (btnLayoutPage && btnLayoutHorizontal) {
    btnLayoutPage.addEventListener("click", () => {
      if (layoutMode === "page") return;
      layoutMode = "page";
      lastFollowMeasure = null;
      btnLayoutPage.classList.add("active");
      btnLayoutHorizontal.classList.remove("active");
      if (osmd) rerenderScore(true);
    });
    btnLayoutHorizontal.addEventListener("click", () => {
      if (layoutMode === "horizontal") return;
      layoutMode = "horizontal";
      lastFollowMeasure = null;
      btnLayoutHorizontal.classList.add("active");
      btnLayoutPage.classList.remove("active");
      if (osmd) rerenderScore(true);
    });
  }

  // ファイル入力 (<input type="file">)
  fileInput.addEventListener("change", (e) => {
    const file = e.target.files[0];
    if (!file) return;
    processFile(file);
  });

  // ドラッグ＆ドロップ・貼り付け (Ctrl+V): 画面のどこでも、楽譜のファイルか楽譜のテキストを開ける
  const SCORE_TEXT_PATTERN = /<(?:score-partwise|score-timewise)[\s>]/;

  function looksLikeScore(text) {
    if (!text) return false;
    const head = text.trimStart().slice(0, 4000);
    return head.startsWith("<") && SCORE_TEXT_PATTERN.test(head);
  }

  // ファイルがあればファイルを、なければ楽譜のテキストとして開く。開けたら true
  function openFromTransfer(transfer) {
    if (transfer.files && transfer.files.length > 0) {
      processFile(transfer.files[0]);
      return true;
    }
    const text = transfer.getData("text/plain");
    if (looksLikeScore(text)) {
      processText(text, msg("pastedScore"));
      return true;
    }
    return false;
  }

  // ファイルか文字列を運んでいるドラッグだけを扱う (それ以外はブラウザの動きに任せる)
  function carriesScore(e) {
    const types = e.dataTransfer ? e.dataTransfer.types : [];
    for (let i = 0; i < types.length; i++) {
      if (types[i] === "Files" || types[i] === "text/plain") return true;
    }
    return false;
  }

  let dragDepth = 0; // 子要素をまたぐたびに dragenter / dragleave が出るので、深さを数える
  globalThis.addEventListener("dragenter", (e) => {
    if (!carriesScore(e)) return;
    e.preventDefault();
    dragDepth++;
    viewportContainer.classList.add("drag-over");
  });
  globalThis.addEventListener("dragover", (e) => {
    if (!carriesScore(e)) return;
    e.preventDefault(); // これが無いと drop が発生しない
    e.dataTransfer.dropEffect = "copy";
  });
  globalThis.addEventListener("dragleave", (e) => {
    if (!carriesScore(e)) return;
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0) viewportContainer.classList.remove("drag-over");
  });
  globalThis.addEventListener("drop", (e) => {
    if (!carriesScore(e)) return;
    e.preventDefault(); // ブラウザがファイルを開いてしまうのを防ぐ
    dragDepth = 0;
    viewportContainer.classList.remove("drag-over");
    openFromTransfer(e.dataTransfer);
  });

  globalThis.addEventListener("paste", (e) => {
    const target = e.target;
    if (
      target instanceof HTMLTextAreaElement ||
      (target instanceof HTMLInputElement && target.type === "text") ||
      target.isContentEditable
    ) return;
    if (e.clipboardData && openFromTransfer(e.clipboardData)) {
      e.preventDefault();
    }
  });

  openScoreFile = processFile; // ?q= で渡された楽譜を開くときにも使う

  // 楽譜のテキスト (貼り付け・ドロップされたもの) を開く
  async function processText(text, title) {
    await loadScoreData(text, title);
  }

  // ファイルの読み込み処理 (.mxl のZIP解凍もサポート)
  async function processFile(file) {
    const fileName = file.name;
    const ext = fileName.split(".").pop().toLowerCase();

    if (ext === "mxl") {
      try {
        loadingOverlay.classList.remove("d-none", "opacity-0");
        loadingTitle.textContent = msg("extractingMxl");

        const arrayBuffer = await file.arrayBuffer();
        const xmlText = extractMusicXml(new Uint8Array(arrayBuffer));
        await loadScoreData(xmlText, fileName);
      } catch (err) {
        console.error("Failed to extract MXL:", err);
        alert(msg("mxlFailed", { message: err.message }));
        loadingOverlay.classList.add("d-none");
      }
    } else {
      // 通常の .musicxml / .xml
      const reader = new FileReader();
      reader.onload = async (event) => {
        await loadScoreData(event.target.result, fileName);
      };
      reader.readAsText(file);
    }
  }
}

// 初期化実行
setupEventListeners();
initApp();
