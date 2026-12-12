import { EMPTY_ENV, lexicalEnvironment } from "./authorization-flow-env.mjs";

// Member/type candidates and return syntax depend only on this immutable source index.
const evaluatorGraphScopes = new WeakMap();
// Fact folds remain keyed by the individual audit, never by the shared member index.
const evaluatorFactScopes = new WeakMap();
const EMPTY_SCOPE_MAP = Object.freeze({});
const PENDING_QUERY = Symbol("pending");
const DESCRIPTOR_FACT = 1;
const IN_FLIGHT = 2;

function getEvaluatorScope(graph, facts) {
  let graphScope = evaluatorGraphScopes.get(graph.members);
  if (!graphScope) {
    const promiseThenEntries = graph.members.get("then") ?? [];
    graphScope = {
      typedMemberCandidates: new WeakMap(),
      canonicalSignatures: new Map(),
      expressionIds: new WeakMap(),
      returnExpressionCache: new WeakMap(),
      spreadArguments: new WeakMap(),
      nextExpressionId: 0,
      onlyExternalPromiseThen: promiseThenEntries.every((entry) => !/\.[cm]?[jt]sx?$/u.test(entry.file)),
    };
    evaluatorGraphScopes.set(graph.members, graphScope);
  }
  let factScopes = evaluatorFactScopes.get(graph);
  if (!factScopes) evaluatorFactScopes.set(graph, (factScopes = []));
  const strictMembers = Boolean(facts.strictMembers);
  const authorityModule = facts.authorityModule ?? "";
  const constants = facts.constants ?? EMPTY_SCOPE_MAP;
  const functions = facts.functions ?? EMPTY_SCOPE_MAP;
  const commandClass = facts.commandClass ?? "";
  const kindShape = facts.kind === undefined ? undefined : Boolean(facts.kind);
  const hasMethod = facts.method !== undefined;
  const fieldKeys = facts.fields ? Object.keys(facts.fields).sort().join(",") : "";
  let factScope = factScopes.find(
    (entry) =>
      entry.strictMembers === strictMembers &&
      entry.authorityModule === authorityModule &&
      entry.constants === constants &&
      entry.functions === functions &&
      entry.commandClass === commandClass &&
      entry.kindShape === kindShape &&
      entry.hasMethod === hasMethod &&
      entry.fieldKeys === fieldKeys,
  );
  if (!factScope) {
    factScope = {
      strictMembers,
      authorityModule,
      constants,
      functions,
      commandClass,
      kindShape,
      hasMethod,
      fieldKeys,
      memberCache: new Map(),
      emptyValueQueries: new WeakMap(),
      emptyFoldQueries: new WeakMap(),
    };
    factScopes.push(factScope);
  }
  return { graphScope, factScope };
}

export function makeEvaluationCache(graph, facts) {
  const { graphScope, factScope } = getEvaluatorScope(graph, facts);
  const lexicalEnv = graph.internEnv?.lexicalEnvironment ?? lexicalEnvironment;
  // Bucket nonempty queries by frame. Evicting a frame can now collect its entire
  // table instead of leaving a sparse depth array in every expression's WeakMap.
  const frameQueries = new WeakMap();
  let queryFlags = 0;
  // For an origin query, find the next depth where any cutoff can change.
  // Descendants, including memo hits, constrain the same remaining distance.
  let room = Infinity;
  let cutoff = false;

  function exceedsBudget(depth, limit) {
    if (depth > limit) {
      cutoff = true;
      return true;
    }
    room = Math.min(room, limit - depth);
    return false;
  }

  function someValueAtAnyDepth(evaluate, expression, env, limit, predicate) {
    for (let depth = 0; depth <= limit; ) {
      room = limit - depth;
      const values = evaluate(expression, env, depth);
      depth += room + 1;
      if (values.some(predicate)) return true;
    }
    return false;
  }

  function read(entry, depth) {
    queryFlags |= entry.flags;
    room = Math.min(room, entry.end - depth);
    cutoff ||= entry.start !== 0;
    return entry.result;
  }

  function markDescriptorFact() {
    queryFlags |= DESCRIPTOR_FACT;
  }

  // Like provenance, these pure queries use immutable argument frames. A shared field
  // expression is one subproblem per frame and remaining depth, not a fresh receiver walk.
  function cachedQuery(cache, expression, env, depth, calculate, pending = null, emptyCache = null) {
    const shared = emptyCache?.get(expression);
    if (env.size === 0 && shared?.[depth] !== undefined) return read(shared[depth], depth);
    let slot = cache.get(expression);
    if (!slot) {
      slot = { closed: undefined, empty: undefined };
      cache.set(expression, slot);
    }
    if (env.size !== 0 && slot.closed === undefined)
      slot.closed = graph.freeParameters ? graph.freeParameters(expression).size === 0 : false;
    const resolvedEnv = slot.closed || env.size === 0 ? EMPTY_ENV : lexicalEnv(expression, env);
    // Each expression and frame usually has one stable answer across many
    // budgets. A cutoff pins the lower end, a pending lookup pins both ends.
    let entries;
    if (resolvedEnv.size === 0) {
      if (shared?.[depth] !== undefined) return read(shared[depth], depth);
    } else {
      entries = frameQueries.get(resolvedEnv);
      if (!entries) frameQueries.set(resolvedEnv, (entries = new Map()));
    }
    const head = entries ? entries.get(slot) : slot.empty;
    let entry = head;
    while (entry && (depth < entry.start || depth > entry.end)) entry = entry.next;
    if (!entry) {
      entry = { result: undefined, flags: 0, start: depth, end: depth, next: head };
      if (entries) entries.set(slot, entry);
      else slot.empty = entry;
    }
    if (entry.result === PENDING_QUERY) {
      queryFlags |= IN_FLIGHT;
      return pending;
    }
    if (entry.result !== undefined) return read(entry, depth);
    entry.result = PENDING_QUERY;
    const parentFlags = queryFlags,
      parentRoom = room,
      parentCutoff = cutoff;
    cutoff = false;
    room = Infinity;
    queryFlags = 0;
    let result, flags;
    try {
      result = calculate(expression, resolvedEnv, depth);
    } finally {
      flags = queryFlags;
      if (!flags) {
        if (!cutoff) entry.start = 0;
        entry.end = depth + room;
      }
      cutoff ||= parentCutoff || Boolean(flags);
      room = Math.min(parentRoom, entry.end - depth);
      queryFlags = parentFlags | flags;
    }
    entry.result = result;
    entry.flags = flags;
    if (!flags && resolvedEnv === EMPTY_ENV && emptyCache) {
      let sharedDepths = emptyCache.get(expression);
      if (!sharedDepths) emptyCache.set(expression, (sharedDepths = []));
      sharedDepths[depth] = entry;
    }
    return result;
  }

  return { graphScope, factScope, cachedQuery, markDescriptorFact, lexicalEnv, exceedsBudget, someValueAtAnyDepth };
}
