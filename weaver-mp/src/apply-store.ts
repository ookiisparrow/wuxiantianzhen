import { reactive } from "vue";

export type TrialStatus = "locked" | "ready" | "working" | "submitted" | "passed";

export interface Work {
  id: string;
  /** 本地临时图或已上传地址；演示作品留空，用 demo 序号画占位图案 */
  src: string;
  demo: number;
  tag: string;
  note: string;
}

export interface Trial {
  status: TrialStatus;
  startedAt: number;
  submittedAt: number;
  passedAt: number;
  photos: string[];
  size: string;
  hours: string;
  note: string;
}

export interface ChatMessage {
  id: string;
  from: "host" | "me" | "system";
  text: string;
  at: number;
}

export interface Terms {
  styles: string;
  pieceRate: string;
  cycle: string;
  qc: string;
  firstBatch: string;
}

export interface ApplyState {
  loggedIn: boolean;
  nickname: string;
  agreement: boolean;
  quiz: {
    answers: Record<string, string[]>;
    score: number;
    submittedAt: number;
  };
  portfolio: {
    items: Work[];
    submittedAt: number;
    reviewedAt: number;
  };
  trial: Trial;
  chat: {
    messages: ChatMessage[];
    terms: Terms;
    agreedAt: number;
  };
  status: "screening" | "approved";
}

const KEY = "gouzhi-apply-v1";

export const DEMO_TAGS = ["玩偶", "花", "胸针", "包", "发饰", "其他"];

export const TERMS: Terms = {
  styles: "小樱桃、草莓",
  pieceRate: "每件 ¥18 / ¥20",
  cycle: "两周发一次",
  qc: "按图解做，重做不另付",
  firstBatch: "先做 6 件，7 天交",
};

function fresh(): ApplyState {
  return {
    loggedIn: false,
    nickname: "阿南",
    agreement: false,
    quiz: { answers: {}, score: 0, submittedAt: 0 },
    portfolio: { items: [], submittedAt: 0, reviewedAt: 0 },
    trial: {
      status: "locked",
      startedAt: 0,
      submittedAt: 0,
      passedAt: 0,
      photos: [],
      size: "",
      hours: "",
      note: "",
    },
    chat: { messages: [], terms: { ...TERMS }, agreedAt: 0 },
    status: "screening",
  };
}

function load(): ApplyState {
  const base = fresh();
  try {
    const saved = uni.getStorageSync(KEY) as Partial<ApplyState> | "";
    if (!saved || typeof saved !== "object") return base;
    return {
      ...base,
      ...saved,
      quiz: { ...base.quiz, ...(saved.quiz ?? {}) },
      portfolio: { ...base.portfolio, ...(saved.portfolio ?? {}) },
      trial: { ...base.trial, ...(saved.trial ?? {}) },
      chat: { ...base.chat, ...(saved.chat ?? {}) },
      status: saved.status === "approved" ? "approved" : "screening",
    };
  } catch {
    return base;
  }
}

export const apply = reactive<ApplyState>(load());

export function saveApply() {
  try {
    uni.setStorageSync(KEY, JSON.parse(JSON.stringify(apply)) as ApplyState);
  } catch {
    // 存储满了也不该打断填写，页面仍可继续。
  }
}

export function resetApply() {
  Object.assign(apply, fresh());
  saveApply();
}

export function login() {
  apply.loggedIn = true;
  apply.agreement = true;
  // 正式版本：uni.login 取 code 换后端 session，再用 chooseAvatar / nickname
  // 让用户补头像昵称。这里保留演示身份。
  saveApply();
}

export function logout() {
  apply.loggedIn = false;
  saveApply();
}

export function requireLogin() {
  if (apply.loggedIn) return true;
  uni.reLaunch({ url: "/pages/login/login" });
  return false;
}

/* ---------------- 第一步：经验问答 ---------------- */

export function setAnswer(qid: string, values: string[]) {
  apply.quiz.answers = { ...apply.quiz.answers, [qid]: values };
  saveApply();
}

export function submitQuiz(score: number) {
  apply.quiz.score = score;
  apply.quiz.submittedAt = Date.now();
  saveApply();
}

/* ---------------- 第二步：作品集 ---------------- */

export function addWork(work: Work) {
  apply.portfolio.items.push(work);
  saveApply();
}

export function updateWork(id: string, patch: Partial<Work>) {
  apply.portfolio.items = apply.portfolio.items.map((item) =>
    item.id === id ? { ...item, ...patch } : item,
  );
  saveApply();
}

export function removeWork(id: string) {
  apply.portfolio.items = apply.portfolio.items.filter((item) => item.id !== id);
  saveApply();
}

export function submitPortfolio() {
  apply.portfolio.submittedAt = Date.now();
  // 真实流程要等审核通过才解锁试钩，这里不提前放行。
  saveApply();
}

export function approvePortfolio() {
  apply.portfolio.reviewedAt = Date.now();
  if (apply.trial.status === "locked") apply.trial.status = "ready";
  saveApply();
}

/* ---------------- 第三步：指定试钩 ---------------- */

export function acceptTrial() {
  apply.trial.status = "working";
  apply.trial.startedAt = Date.now();
  saveApply();
}

export function submitTrial(input: {
  photos: string[];
  size: string;
  hours: string;
  note: string;
}) {
  apply.trial.photos = input.photos;
  apply.trial.size = input.size;
  apply.trial.hours = input.hours;
  apply.trial.note = input.note;
  apply.trial.submittedAt = Date.now();
  apply.trial.status = "submitted";
  saveApply();
}

export function passTrial() {
  apply.trial.status = "passed";
  apply.trial.passedAt = Date.now();
  saveApply();
}

export function trialHoursLeft() {
  if (apply.trial.status !== "working" || !apply.trial.startedAt) return 0;
  const deadline = apply.trial.startedAt + 72 * 3600 * 1000;
  return Math.max(0, Math.ceil((deadline - Date.now()) / 3600000));
}

/* ---------------- 第四步：合作沟通 ---------------- */

export function addMessage(from: ChatMessage["from"], text: string) {
  const message: ChatMessage = {
    id: `m-${Date.now()}-${Math.random().toString(16).slice(2, 6)}`,
    from,
    text,
    at: Date.now(),
  };
  apply.chat.messages.push(message);
  saveApply();
  return message;
}

export function confirmTerms() {
  apply.chat.agreedAt = Date.now();
  apply.status = "approved";
  saveApply();
}

/* ---------------- 进度 ---------------- */

export function stageDone() {
  return {
    quiz: Boolean(apply.quiz.submittedAt),
    portfolio: Boolean(apply.portfolio.submittedAt),
    trial: apply.trial.status === "passed",
    chat: Boolean(apply.chat.agreedAt),
  };
}

export function nextStage(): "quiz" | "portfolio" | "trial" | "chat" | "done" {
  const done = stageDone();
  if (!done.quiz) return "quiz";
  if (!done.portfolio) return "portfolio";
  if (!done.trial) return "trial";
  if (!done.chat) return "chat";
  return "done";
}

export const STAGE_ROUTE: Record<string, string> = {
  quiz: "/pages/apply/quiz",
  portfolio: "/pages/apply/portfolio",
  trial: "/pages/apply/trial",
  chat: "/pages/apply/chat",
  done: "/pages/pick/pick",
};

export function nextSettlementLabel() {
  const now = new Date();
  const day = now.getDate();
  if (day < 15) return `本月 15 日`;
  const last = new Date(now.getFullYear(), now.getMonth() + 1, 0).getDate();
  if (day < last) return `本月 ${last} 日`;
  return "下月 15 日";
}

/* ---------------- 演示数据 ---------------- */

export function seedDemoWorks() {
  if (apply.portfolio.items.length) return;
  const works: Work[] = [
    { id: "demo-1", src: "", demo: 0, tag: "胸针", note: "小樱桃，做了 20 多件，针脚比较匀。" },
    { id: "demo-2", src: "", demo: 1, tag: "玩偶", note: "兔子玩偶，第一次做立体减针。" },
    { id: "demo-3", src: "", demo: 2, tag: "花束", note: "郁金香花束，包了花杆。" },
    { id: "demo-4", src: "", demo: 3, tag: "发饰", note: "发夹，用剩线拼的配色。" },
  ];
  apply.portfolio.items = works;
  saveApply();
}

export function seedQuizAnswers() {
  // 每题取第一个选项，用于演示推进。
  apply.quiz.answers = {
    q1: ["1-3"],
    q2: ["short", "inc", "ring", "slip"],
    q3: ["solo"],
    q4: ["pin", "doll", "flower"],
    q5: ["10-20"],
    q6: ["1-2"],
    q7: ["redo"],
    q8: ["long"],
  };
  saveApply();
}
