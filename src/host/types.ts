/** The parts of codexhost v1 extension APIs used by Relay Baton. */
export interface HostActivity {
  epoch: string;
  revision: number;
  running: number;
  waiting: number;
  sessions: {
    threadId: string;
    title: string;
    project: string;
    harness?: { id: string; name: string };
    state: "idle" | "running" | "waiting" | "completed" | "failed";
    updatedAt: number;
  }[];
  notifications: {
    threadId: string;
    key: string;
    kind: "completed" | "failed" | "approval" | "question";
    revision: number;
  }[];
}

export interface HarnessPresentation {
  id: string;
  name: string;
  icon?: string;
  iconStyle?: {
    background?: string;
    borderRadius?: number;
    paddingRatio?: number;
    vector?: {
      viewBox: string;
      color: string;
      paths: { d: string; fillRule?: "evenodd" | "nonzero"; fill?: string }[];
    };
  };
}

export interface BackendContext {
  readonly extensionId: string;
  readonly extensionDir: string;
  readonly dataDir: string;
  readSettings(): Promise<Record<string, unknown>>;
  writeSettings(values: Record<string, unknown>): Promise<Record<string, unknown>>;
  handle(method: string, handler: (params: unknown) => unknown | Promise<unknown>): void;
  activity: { read(): Promise<HostActivity> };
  harnesses: { describe(harnessId: string): Promise<HarnessPresentation | null> };
}

export interface ThreadTreeSnapshot {
  revision: number;
  parents: Record<string, string>;
  handoffs?: Record<string, { sourceThreadId: string; createdAtMs: number }>;
  nodes: Record<string, {
    harnessId: string;
    title?: string;
    status: "running" | "waiting" | "idle" | "unknown";
    archived: boolean;
    updatedAtMs?: number;
  }>;
  truncated: boolean;
}

export interface DesktopSidebarRow {
  readonly element: HTMLElement;
  readonly hostId: string | null;
  readonly isLocal: boolean;
  readonly threadId: string | null;
  readonly draftId: string | null;
  isConnected(): boolean;
}

export interface StorageApi {
  get(): Promise<Record<string, unknown>>;
  set(values: Record<string, unknown>): Promise<Record<string, unknown>>;
  onChange(listener: (values: Record<string, unknown>) => void): () => void;
}

export interface BackendApi {
  invoke(method: string, params?: unknown): Promise<unknown>;
}

interface NavigationApi {
  openThread(threadId: string): Promise<void>;
}

export interface DesktopApi {
  readonly id: string;
  readonly apiVersion: 1;
  readonly signal: AbortSignal;
  sidebar: { observeRows(listener: (rows: readonly DesktopSidebarRow[]) => void): () => void };
  threads: { watchTree(listener: (tree: ThreadTreeSnapshot) => void): () => void };
  navigate: NavigationApi;
  dom: {
    mount(node: Element, parent: Element, position?: "append" | "prepend" | "before" | "after"): void;
    mark(target: Element, name: string): void;
    unmark(target: Element, name: string): void;
  };
  storage: StorageApi;
  backend: BackendApi;
  track(teardown: () => void): void;
}

export type DesktopDefine = (definition: {
  activate(api: DesktopApi): void | (() => void) | Promise<void | (() => void)>;
}) => void;

export interface WebApi {
  readonly id: string;
  readonly apiVersion: 1;
  readonly signal: AbortSignal;
  dom: {
    mount(
      target: Element | "app" | "topbar" | "sidebar" | "conversation" | "composer-dock",
      position?: "append" | "prepend",
    ): { container: HTMLElement; dispose: () => void } | undefined;
  };
  track(teardown: () => void): void;
  assets: { url(path: string): string };
  storage: StorageApi;
  backend: BackendApi;
  navigate: NavigationApi;
}

export interface PageApi {
  readonly id: string;
  readonly apiVersion: 1;
  readonly hostTarget: "desktop" | "web";
  readonly locale: string;
  onLocaleChange(listener: (locale: string) => void): () => void;
  readonly colorScheme: "light" | "dark";
  onColorSchemeChange(listener: (scheme: "light" | "dark") => void): () => void;
  readonly signal: AbortSignal;
  assets: { url(path: string): Promise<string> };
  storage: StorageApi;
  backend: BackendApi;
}
