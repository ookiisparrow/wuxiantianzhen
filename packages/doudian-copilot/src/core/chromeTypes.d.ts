declare namespace chrome {
  namespace runtime {
    interface MessageSender { tab?: tabs.Tab; id?: string }
    const id: string;
    function sendMessage<T = any>(message: unknown): Promise<T>;
    function getURL(path: string): string;
    function getManifest(): { version: string; [key: string]: any };
    function reload(): void;
    const onMessage: { addListener(cb: (message: any, sender: MessageSender, sendResponse: (res?: any) => void) => boolean | void): void };
    const onInstalled: { addListener(cb: () => void): void };
  }
  namespace storage {
    const local: {
      get<T extends Record<string, any> = Record<string, any>>(keys?: string | string[] | null): Promise<T>;
      set(items: Record<string, any>): Promise<void>;
      remove(keys: string | string[]): Promise<void>;
    };
  }
  namespace permissions {
    function request(permissions: { permissions?: string[]; origins?: string[] }): Promise<boolean>;
  }
  namespace tabs {
    interface Tab { id?: number; url?: string; status?: string; windowId?: number; active?: boolean }
    function query(q: { active?: boolean; lastFocusedWindow?: boolean; url?: string | string[] }): Promise<Tab[]>;
    function get(tabId: number): Promise<Tab>;
    function sendMessage<T = any>(tabId: number, message: unknown): Promise<T>;
    function create(props: { url: string; active?: boolean }): Promise<Tab>;
    function update(tabId: number, props: { url?: string; active?: boolean }): Promise<Tab>;
    const onUpdated: {
      addListener(cb: (tabId: number, info: { status?: string; url?: string }, tab: Tab) => void): void;
      removeListener(cb: (tabId: number, info: { status?: string; url?: string }, tab: Tab) => void): void;
    };
  }
  namespace sidePanel {
    function setPanelBehavior(opts: { openPanelOnActionClick?: boolean }): Promise<void>;
    function open(opts: { windowId?: number; tabId?: number }): Promise<void>;
  }
  namespace action {
    const onClicked: { addListener(cb: (tab: tabs.Tab) => void): void };
  }
  namespace alarms {
    interface Alarm { name: string; scheduledTime: number; periodInMinutes?: number }
    function get(name: string): Promise<Alarm | undefined>;
    function create(name: string, info: { delayInMinutes?: number; periodInMinutes?: number }): void;
    function clear(name?: string): Promise<boolean>;
    const onAlarm: { addListener(cb: (alarm: Alarm) => void): void };
  }
  namespace notifications {
    function create(id: string, opts: { type: "basic"; iconUrl: string; title: string; message: string; priority?: number }): Promise<string> | void;
  }
}
