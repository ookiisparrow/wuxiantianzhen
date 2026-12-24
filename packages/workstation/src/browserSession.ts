import { AsyncLocalStorage } from "node:async_hooks";

declare const BROWSER_LOCK_BRAND: unique symbol;

export interface BrowserLockToken {
  readonly [BROWSER_LOCK_BRAND]: "BrowserLockToken";
  readonly opName: string;
  readonly acquiredAt: number;
}

export const BIND_BROWSER_SESSION_SYM = Symbol("wxtz.bindBrowserSession");

export type BrowserLockOwnerGuard = ((token: BrowserLockToken, opLabel?: string) => void) & {
  [BIND_BROWSER_SESSION_SYM]?: (session: BrowserSession) => void;
};

const ACTIVE_LOCK_OWNERS = new WeakMap<BrowserLockToken, BrowserSession>();
const ACTIVE_LOCKED_SESSIONS = new Set<BrowserSession>();
const turnSessions: BrowserSession[] = [];
let turnFlushScheduled = false;

function recordTurnSession(session: BrowserSession): void {
  turnSessions.push(session);
  if (!turnFlushScheduled) {
    turnFlushScheduled = true;
    queueMicrotask(() => {
      turnSessions.length = 0;
      turnFlushScheduled = false;
    });
  }
}

export function attachBrowserSessionBinder(
  target: object,
  binder: (session: BrowserSession) => void,
): void {
  Object.defineProperty(target, BIND_BROWSER_SESSION_SYM, {
    value: binder,
    writable: false,
    configurable: false,
    enumerable: false,
  });
}

export function bindTransportBrowserSession(target: object, session: BrowserSession): void {
  const fn: unknown = Reflect.get(target, BIND_BROWSER_SESSION_SYM);
  if (typeof fn === "function") {
    Reflect.apply(fn, target, [session]);
  }
}

export function isActiveBrowserLockToken(token: unknown): token is BrowserLockToken {
  return Boolean(token && typeof token === "object" && ACTIVE_LOCK_OWNERS.has(token as BrowserLockToken));
}

export function assertBrowserLockToken(token: BrowserLockToken, opLabel = "browser_write"): void {
  if (!isActiveBrowserLockToken(token)) {
    throw new Error(`BROWSER_LOCK_REQUIRED: ${opLabel} 必须在 BrowserSession.runExclusive 持锁上下文内调用`);
  }
}

export function createBrowserLockOwnerGuard(
  initialSession?: BrowserSession,
): BrowserLockOwnerGuard {
  let boundSession: BrowserSession | undefined = initialSession ?? turnSessions[0];
  const guard: BrowserLockOwnerGuard = (token: BrowserLockToken, opLabel = "browser_write"): void => {
    const owner = token && typeof token === "object" ? ACTIVE_LOCK_OWNERS.get(token) : undefined;
    if (!owner) {
      throw new Error(`BROWSER_LOCK_REQUIRED: ${opLabel} 必须在 BrowserSession.runExclusive 持锁上下文内调用`);
    }
    if (!boundSession) {
      const firstActive = ACTIVE_LOCKED_SESSIONS.values().next().value;
      if (firstActive && firstActive !== owner) {
        throw new Error(
          `BROWSER_SESSION_SPLIT_OWNER: ${opLabel} 拒绝未绑定传输层在已有持锁会话「${firstActive.getCurrentOp() ?? "unknown"}」期间被其他 BrowserSession 抢占`,
        );
      }
      boundSession = owner;
      return;
    }
    boundSession.assertOwnedLockToken(token, opLabel);
  };
  guard[BIND_BROWSER_SESSION_SYM] = (session: BrowserSession): void => {
    if (!boundSession) boundSession = session;
  };
  return guard;
}

export class BrowserSession {
  private readonly nowFn: () => number;
  private readonly activeLockContext = new AsyncLocalStorage<BrowserLockToken>();
  private locked = false;
  private currentOp?: string;

  constructor(opts?: { nowFn?: () => number }) {
    this.nowFn = opts?.nowFn ?? Date.now;
    recordTurnSession(this);
  }

  isLocked(): boolean {
    return this.locked;
  }

  getCurrentOp(): string | undefined {
    return this.currentOp;
  }

  getCurrentLockToken(): BrowserLockToken | undefined {
    const token = this.activeLockContext.getStore();
    return token && this.isOwnedLockToken(token) ? token : undefined;
  }

  isOwnedLockToken(token: unknown): token is BrowserLockToken {
    return Boolean(token && typeof token === "object" && ACTIVE_LOCK_OWNERS.get(token as BrowserLockToken) === this);
  }

  assertOwnedLockToken(token: BrowserLockToken, opLabel = "browser_write"): void {
    const owner = token && typeof token === "object" ? ACTIVE_LOCK_OWNERS.get(token) : undefined;
    if (!owner) {
      throw new Error(`BROWSER_LOCK_REQUIRED: ${opLabel} 必须在 BrowserSession.runExclusive 持锁上下文内调用`);
    }
    if (owner !== this) {
      throw new Error(
        `BROWSER_SESSION_SPLIT_OWNER: ${opLabel} 收到了由其他 BrowserSession 实例签发的锁令牌（当前共享锁${this.locked ? `正被「${this.currentOp ?? "unknown"}」持有` : "未持有"}）`,
      );
    }
  }

  async runExclusive<T>(opName: string, fn: (token: BrowserLockToken) => Promise<T>): Promise<T> {
    if (this.locked) {
      throw new Error(
        `BROWSER_BUSY: 工作站浏览器正被任务「${this.currentOp ?? "unknown"}」独占，已拒绝并发操作（${opName}）`,
      );
    }
    this.locked = true;
    this.currentOp = opName;
    const token = Object.freeze({
      opName,
      acquiredAt: this.nowFn(),
    }) as BrowserLockToken;
    ACTIVE_LOCK_OWNERS.set(token, this);
    ACTIVE_LOCKED_SESSIONS.add(this);
    try {
      return await this.activeLockContext.run(token, () => fn(token));
    } finally {
      ACTIVE_LOCK_OWNERS.delete(token);
      ACTIVE_LOCKED_SESSIONS.delete(this);
      this.locked = false;
      this.currentOp = undefined;
    }
  }
}

Object.defineProperty(BrowserSession.prototype, "constructor", {
  value: undefined,
  writable: false,
  configurable: false,
  enumerable: false,
});
