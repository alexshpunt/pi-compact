import {
  AgentSession,
  SettingsManager,
  type CompactionResult,
  type ExtensionRunner,
  type ExtensionContext,
  type SessionBeforeCompactResult,
} from "@earendil-works/pi-coding-agent";

type ReadonlySessionManager = ExtensionContext["sessionManager"];
interface AuthoredCompaction {
  instructions: string;
  summary: string;
  isCurrent(): boolean;
  prepare(session: AgentSession, tokensBefore: number, signal: AbortSignal, boundary: boolean): CompactionResult;
  boundaryFinished(session: AgentSession, applied: boolean): void;
}

type BoundarySession = {
  _compactBeforeNextAssistantResponse(this: AgentSession, context: unknown): Promise<unknown>;
  _runAutoCompaction(reason: "threshold", willRetry: false): Promise<boolean>;
};
type BoundaryHook = BoundarySession["_compactBeforeNextAssistantResponse"];

interface AdapterState {
  users: Set<symbol>;
  requests: WeakMap<ReadonlySessionManager, AuthoredCompaction>;
  original: AgentSession["compact"];
  wrapped: AgentSession["compact"];
  originalBoundary?: BoundaryHook;
  wrappedBoundary?: BoundaryHook;
  autoCompactionHolds: Set<symbol>;
  restoreAutoCompaction?: () => void;
}

const adapterKey = Symbol.for("@alexshp/pi-compact/native-compaction");
const prototype = AgentSession.prototype as AgentSession & { [adapterKey]?: AdapterState };

// Restore the original descriptor, including inherited methods. Never undo a later wrapper.
function override<T extends object, K extends keyof T>(target: T, key: K, value: T[K]): () => void {
  const descriptor = Object.getOwnPropertyDescriptor(target, key);
  target[key] = value;
  return () => {
    if (target[key] !== value) return;
    if (descriptor) Object.defineProperty(target, key, descriptor);
    else delete target[key];
  };
}

async function compactWithHandoff<T>(session: AgentSession, request: AuthoredCompaction, boundary: boolean, run: () => Promise<T>, onSaved?: () => void): Promise<T> {
  const manager = session.sessionManager;
  const runner = session.extensionRunner;
  if (!runner) throw new Error("The compaction extension runner is unavailable.");
  const assertCurrent = () => {
    if (!request.isCurrent()) throw new Error("The session changed before compaction could finish.");
  };
  assertCurrent();
  let savedId: string | undefined;
  let restoreSettings = () => {};
  let restoreSubscribe = () => {};
  let restoreAppend = () => {};
  let restoreEmit = () => {};
  let unsubscribe = () => {};
  const cleanup = () => {
    unsubscribe();
    restoreSubscribe();
    restoreSettings();
    restoreEmit();
    restoreAppend();
  };
  const subscribe = session.subscribe;
  // Native preparation rejects short sessions before dispatching the extension hook.
  // Change only its planning budget, synchronously after the real start event. The
  // actual retained boundary is computed later from the unchanged resolved settings.
  const observe: Parameters<AgentSession["subscribe"]>[0] = (event) => {
    if (event.type === "compaction_end" && event.reason === "manual") {
      cleanup();
      return;
    }
    if (event.type !== "compaction_start" || event.reason !== "manual") return;
    const getSettings = session.settingsManager.getCompactionSettings;
    restoreSettings = override(session.settingsManager, "getCompactionSettings", function (this: AgentSession["settingsManager"], ...args) {
      restoreSettings();
      return { ...getSettings.apply(this, args), keepRecentTokens: 0 };
    });
  };
  const listen = () => subscribe.call(session, observe);
  unsubscribe = listen();
  if (boundary) {
    // Auto compaction reads its preparation settings before emitting compaction_start.
    const getSettings = session.settingsManager.getCompactionSettings;
    restoreSettings = override(session.settingsManager, "getCompactionSettings", function (this: AgentSession["settingsManager"], ...args) {
      restoreSettings();
      return { ...getSettings.apply(this, args), keepRecentTokens: 0 };
    });
  }
  // Wrappers entered by the native call may add observers after us. Keep planning
  // last so every passive start listener reads the original settings.
  restoreSubscribe = override(session, "subscribe", function (this: AgentSession, listener) {
    unsubscribe();
    const remove = subscribe.call(this, listener);
    unsubscribe = listen();
    return remove;
  });
  const append = manager.appendCompaction;
  restoreAppend = override(manager, "appendCompaction", function (this: AgentSession["sessionManager"], ...args) {
    assertCurrent();
    if (args[0] !== request.summary) throw new Error("Compaction changed the authored summary.");
    savedId = append.apply(this, args);
    onSaved?.();
    return savedId;
  });
  const emit = runner.emit.bind(runner);
  type Event = Parameters<ExtensionRunner["emit"]>[0];
  const dispatch: ExtensionRunner["emit"] = async function <T extends Event>(this: ExtensionRunner, event: T) {
    if (event.type === "session_compact" && savedId) {
      const entry = manager.getEntry(savedId);
      if (!entry || entry.type !== "compaction") throw new Error("The saved compaction entry is unavailable.");
      // Native versions which look up by summary can select an earlier identical handoff.
      event = { ...event, compactionEntry: entry };
    }
    const result = await emit(event);
    if (event.type !== "session_before_compact" || (boundary ? event.reason !== "threshold" : event.customInstructions !== request.instructions)) {
      return result;
    }
    restoreSettings();
    if ((result as SessionBeforeCompactResult | undefined)?.cancel) {
      return result;
    }
    assertCurrent();
    if (event.signal.aborted) throw new Error("Compaction was cancelled.");
    const supplied: SessionBeforeCompactResult = {
      compaction: request.prepare(session, event.preparation.tokensBefore, event.signal, boundary),
    };
    // The generic runner return type is conditional on the event discriminant above.
    return supplied as Awaited<ReturnType<typeof emit<T>>>;
  };
  restoreEmit = override(runner, "emit", dispatch);
  try {
    return await run();
  } finally {
    cleanup();
  }
}

/** Scoped adapter for Pi's native compaction lifecycle, including its private next-turn hook. */
export function createNativeCompactionAdapter() {
  let state = prototype[adapterKey];
  if (!state) {
    const original = prototype.compact;
    state = { users: new Set(), requests: new WeakMap(), original, wrapped: original, autoCompactionHolds: new Set() };
    const shared = state;
    shared.wrapped = function (this: AgentSession, ...args) {
      const request = shared.requests.get(this.sessionManager);
      if (!request || args[0] !== request.instructions) return original.apply(this, args);
      return compactWithHandoff(this, request, false, () => original.apply(this, args));
    };
    const boundaryPrototype = prototype as unknown as BoundarySession;
    const originalBoundary = boundaryPrototype._compactBeforeNextAssistantResponse;
    if (typeof originalBoundary === "function" && typeof boundaryPrototype._runAutoCompaction === "function") {
      shared.originalBoundary = originalBoundary;
      shared.wrappedBoundary = async function (this: AgentSession, context: unknown) {
        const request = shared.requests.get(this.sessionManager);
        if (request && request.isCurrent()) {
          let applied = false;
          try {
            await compactWithHandoff(this, request, true, () => (this as unknown as BoundarySession)._runAutoCompaction("threshold", false), () => { applied = true; });
          } finally {
            request.boundaryFinished(this, applied);
          }
        }
        return originalBoundary.call(this, context);
      };
      boundaryPrototype._compactBeforeNextAssistantResponse = shared.wrappedBoundary;
    }
    prototype[adapterKey] = state;
    prototype.compact = shared.wrapped;
  }
  const owner = Symbol();
  state.users.add(owner);
  const shared = state;
  let unregister = () => {};
  const resumeAutoCompaction = () => {
    if (!shared.autoCompactionHolds.delete(owner) || shared.autoCompactionHolds.size !== 0) return;
    shared.restoreAutoCompaction?.();
    shared.restoreAutoCompaction = undefined;
  };
  return {
    suspendAutoCompaction() {
      // All native auto checks read this getter. The setter would persist the change.
      if (shared.autoCompactionHolds.size === 0) {
        shared.restoreAutoCompaction = override(SettingsManager.prototype, "getCompactionEnabled", () => false);
      }
      shared.autoCompactionHolds.add(owner);
      return resumeAutoCompaction;
    },
    schedule(manager: ReadonlySessionManager, request: AuthoredCompaction) {
      unregister();
      shared.requests.set(manager, request);
      unregister = () => {
        if (shared.requests.get(manager) === request) shared.requests.delete(manager);
      };
      return unregister;
    },
    dispose() {
      resumeAutoCompaction();
      unregister();
      shared.users.delete(owner);
      if (shared.users.size !== 0) return;
      if (prototype.compact === shared.wrapped) prototype.compact = shared.original;
      const boundaryPrototype = prototype as unknown as BoundarySession;
      if (shared.originalBoundary && boundaryPrototype._compactBeforeNextAssistantResponse === shared.wrappedBoundary) {
        boundaryPrototype._compactBeforeNextAssistantResponse = shared.originalBoundary;
      }
      if (prototype[adapterKey] === shared) delete prototype[adapterKey];
    },
  };
}
