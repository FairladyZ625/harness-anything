------------------------ MODULE RelationCycleAdmission ------------------------
(*
 * Lightweight TLA+ specification for sharded-lock WITH RECURSIVE relation cycle admission
 * under PostgreSQL READ COMMITTED isolation (dec_3F31A2184E7777459444545963 CH2 /
 * dec_DD7DA3AA02A0E81DC41183154E CH3).
 *
 * Models concurrent writers submitting candidate directed edges (e.g., A -> B and B -> A)
 * scoped to (tenant, project, policy_epoch, cycle_domain).
 *
 * - With UseShardedLock = TRUE  (RelationCycleAdmission.cfg):
 *     Each writer acquires the transaction-scoped sharded lock for its cycle domain
 *     (`pg_advisory_xact_lock(hash(tenant, project, policy_epoch, domain))`) before
 *     evaluating `WITH RECURSIVE` reachability over committed edges and inserting its edge.
 *     Invariant `NoDirectedCycle` holds across every reachable state.
 *
 * - With UseShardedLock = FALSE (RelationCycleAdmission_Counterexample.cfg):
 *     Writers evaluate `WITH RECURSIVE` without holding the sharded domain lock.
 *     T1 checks `A -> B` (no path B ~> A), T2 concurrently checks `B -> A` (no path A ~> B),
 *     both commit, violating `NoDirectedCycle` via READ COMMITTED / SNAPSHOT ISOLATION
 *     Write Skew.
 *)

EXTENDS Naturals, FiniteSets

CONSTANTS
  Nodes,           \* Set of entity refs, e.g. {"A", "B", "C"}
  Domains,         \* Set of acyclic cycle domains, e.g. {"depends-on", "supersedes"}
  Writers,         \* Set of concurrent transaction ids, e.g. {"w1", "w2"}
  WriterDomain,    \* Function [Writers -> Domains]
  WriterSource,    \* Function [Writers -> Nodes]
  WriterTarget,    \* Function [Writers -> Nodes]
  UseShardedLock   \* BOOLEAN: TRUE enables sharded xact lock; FALSE reproduces Write Skew

VARIABLES
  edges,           \* Set of committed directed edges <<domain, src, tgt>>
  lockOwner,       \* Function [Domains -> Writers \cup {"none"}]
  pc               \* Function [Writers -> {"idle", "locked", "checked", "committed", "rejected"}]

vars == <<edges, lockOwner, pc>>

\* Directed reachability within a single cycle domain (mirrors WITH RECURSIVE reach CTE).
RECURSIVE ReachInSteps(_, _, _, _, _)
ReachInSteps(E, d, u, v, steps) ==
  IF steps = 0 THEN FALSE
  ELSE IF <<d, u, v>> \in E THEN TRUE
  ELSE \E mid \in Nodes :
         <<d, u, mid>> \in E /\ ReachInSteps(E, d, mid, v, steps - 1)

Reachable(E, d, u, v) ==
  ReachInSteps(E, d, u, v, Cardinality(Nodes))

TypeOK ==
  /\ edges \subseteq (Domains \X Nodes \X Nodes)
  /\ lockOwner \in [Domains -> (Writers \cup {"none"})]
  /\ pc \in [Writers -> {"idle", "locked", "checked", "committed", "rejected"}]

Init ==
  /\ edges = {}
  /\ lockOwner = [d \in Domains |-> "none"]
  /\ pc = [w \in Writers |-> "idle"]

AcquireLock(w) ==
  LET d == WriterDomain[w] IN
  /\ pc[w] = "idle"
  /\ IF UseShardedLock
     THEN /\ lockOwner[d] = "none"
          /\ lockOwner' = [lockOwner EXCEPT ![d] = w]
     ELSE UNCHANGED lockOwner
  /\ pc' = [pc EXCEPT ![w] = "locked"]
  /\ UNCHANGED edges

CheckAcyclic(w) ==
  LET d == WriterDomain[w]
      s == WriterSource[w]
      t == WriterTarget[w]
  IN
  /\ pc[w] = "locked"
  /\ IF s = t \/ Reachable(edges, d, t, s)
     THEN /\ pc' = [pc EXCEPT ![w] = "rejected"]
          /\ lockOwner' = IF UseShardedLock /\ lockOwner[d] = w
                          THEN [lockOwner EXCEPT ![d] = "none"]
                          ELSE lockOwner
     ELSE /\ pc' = [pc EXCEPT ![w] = "checked"]
          /\ UNCHANGED lockOwner
  /\ UNCHANGED edges

CommitEdge(w) ==
  LET d == WriterDomain[w]
      s == WriterSource[w]
      t == WriterTarget[w]
  IN
  /\ pc[w] = "checked"
  /\ edges' = edges \cup {<<d, s, t>>}
  /\ pc' = [pc EXCEPT ![w] = "committed"]
  /\ lockOwner' = IF UseShardedLock /\ lockOwner[d] = w
                  THEN [lockOwner EXCEPT ![d] = "none"]
                  ELSE lockOwner

Next ==
  \E w \in Writers : AcquireLock(w) \/ CheckAcyclic(w) \/ CommitEdge(w)

Spec == Init /\ [][Next]_vars

\* Primary Safety Invariant: no cycle domain ever contains a directed cycle.
NoDirectedCycle ==
  \A d \in Domains, n \in Nodes : ~Reachable(edges, d, n, n)

\* Mutual Exclusion Invariant when sharded lock is enabled.
LockMutualExclusion ==
  UseShardedLock =>
    \A w1, w2 \in Writers :
      (w1 # w2 /\ WriterDomain[w1] = WriterDomain[w2]) =>
        ~((pc[w1] \in {"locked", "checked"}) /\ (pc[w2] \in {"locked", "checked"}))

\* Concrete TLC model bindings for RelationCycleAdmission.cfg (sharded lock ON).
LockedWriterDomain == [w \in {"w1", "w2", "w3"} |-> IF w = "w3" THEN "supersedes" ELSE "depends-on"]
LockedWriterSource == [w \in {"w1", "w2", "w3"} |-> IF w = "w1" THEN "A" ELSE "B"]
LockedWriterTarget == [w \in {"w1", "w2", "w3"} |-> IF w = "w1" THEN "B" ELSE "A"]

\* Concrete TLC model bindings for RelationCycleAdmission_Counterexample.cfg (sharded lock OFF).
UnlockedWriterDomain == [w \in {"w1", "w2"} |-> "depends-on"]
UnlockedWriterSource == [w \in {"w1", "w2"} |-> IF w = "w1" THEN "A" ELSE "B"]
UnlockedWriterTarget == [w \in {"w1", "w2"} |-> IF w = "w1" THEN "B" ELSE "A"]

=============================================================================
