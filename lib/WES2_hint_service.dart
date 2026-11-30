import 'e1rm.dart';
import 'package:meta/meta.dart';

import 'WES2_models.dart';
import 'bb3_hint_service.dart';
import 'bb3_planned_exercise_service.dart';
import 'periodization_model_utils.dart';
import 'increment_grid.dart';
import 'wes2_cascade_resolver.dart';
import 'wes2_hint_input.dart';
import 'wes2_setn_solver.dart';
import 'progression_engine.dart';
import 'wes2_hint_trace.dart';

abstract class Wes2HintService {
  /// Resolves a row forward under explicit [prescriptions].
  ///
  /// The cascade entry point: input is rebuilt from actuals + prescriptions
  /// only, so no hint from a previous pass can influence the result.
  /// [fromSet] recomputes from that set onward, with [existingFinals]
  /// supplying the untouched earlier sets.
  Wes2ExerciseRow resolveRow({
    required Wes2ExerciseRow row,
    required Wes2Prescriptions prescriptions,
    required String uid,
    required DateTime date,
    int fromSet,
    List<Wes2SetState> existingFinals,
  });

  /// Recompute hints for a single exercise row.
  /// Returns a new row with hintValue populated on each Wes2FieldState.
  /// Never overwrites actualValue.
  Wes2ExerciseRow computeRowHints({
    required Wes2ExerciseRow row,
    required String blockId,
    required String uid,
    required DateTime date,
  });

  /// Recompute hints for all rows in a day session.
  List<Wes2ExerciseRow> computeAllHints({
    required List<Wes2ExerciseRow> rows,
    required String blockId,
    required String uid,
    required DateTime date,
  });
}

/// Phase 21D implementation: computes Set 1 model hints, then cascades
/// Set 2+ hints from the immediately prior resolved set using WES drop-off
/// group math.  Explicit BB3 hint values are never overwritten.
class Wes2HintServiceImpl implements Wes2HintService {
  final Map<String, dynamic> exerciseSettings;
  final Map<String, String> exerciseTypes;
  final DateTime blockStartDate;
  final DateTime? blockEndDate;
  final String uid;


  const Wes2HintServiceImpl({
    required this.exerciseSettings,
    required this.blockStartDate,
    required this.blockEndDate,
    required this.uid,
    this.exerciseTypes = const {},
  });

  /// Resolves the whole row forward under explicit [prescriptions].
  ///
  /// This is the entry point the controller uses: the input is rebuilt from
  /// actuals + prescriptions only ([Wes2HintInput]), so no generated hint from
  /// a previous pass can influence the result, and the cascade then runs
  /// through [Wes2CascadeResolver] (accepted-hint view included).
  ///
  /// [fromSet] recomputes only from that set onward; [existingFinals] supplies
  /// the untouched earlier sets, whose last member is the first predecessor.
  @override
  Wes2ExerciseRow resolveRow({
    required Wes2ExerciseRow row,
    required Wes2Prescriptions prescriptions,
    required String uid,
    required DateTime date,
    int fromSet = 0,
    List<Wes2SetState> existingFinals = const <Wes2SetState>[],
  }) {
    final Wes2RowHintContext ctx = buildRowContext(row: row, uid: uid, date: date);
    final Wes2ExerciseRow input = Wes2HintInput.build(
      row,
      prescriptions: prescriptions,
      setCount: ctx.effectiveCount,
    );
    final Wes2ExerciseRow processed = ctx.preprocessTimed(input);
    // The pure Set 1 fallback must be built from THIS input, not from the row
    // that came in: after a removal the incoming row still carries the hint
    // its old position left behind, so the solve and its fallback were using
    // different prescriptions.
    ctx.bindInput(processed);
    return Wes2CascadeResolver.resolveRow(
      input: processed,
      computer: ctx,
      fromSet: fromSet,
      existingFinals: existingFinals,
    );
  }

  @override
  Wes2ExerciseRow computeRowHints({
    required Wes2ExerciseRow row,
    required String blockId,
    required String uid,
    required DateTime date,
  }) {
    // Prescriptions are whatever the caller already marked as BB3 locks on the
    // row (planned-day load, the BB3 day panel's Set 1). A generated or
    // recovered display hint has a different origin and is never promoted.
    return resolveRow(
      row: row,
      prescriptions: Wes2HintInput.prescriptionsFromRow(row),
      uid: uid,
      date: date,
    );
  }

  /// Builds the per-row context (week/session indices, plan count, timed and
  /// bodyweight flags) once per pass. Exposed so the controller can resolve
  /// one row repeatedly without recomputing DUP resolution each time.
  Wes2RowHintContext buildRowContext({
    required Wes2ExerciseRow row,
    required String uid,
    required DateTime date,
  }) {
    final base =
        DateTime(blockStartDate.year, blockStartDate.month, blockStartDate.day);
    final sel = DateTime(date.year, date.month, date.day);
    final days = sel.difference(base).inDays;
    final weekIndex = days ~/ 7;
    // Block-relative weekday position. It is the index WES2 uses for the plan
    // rep target and the RIR session of every model (origin/main behaviour,
    // preserved deliberately; a missing sessionN falls back to session1 in
    // getRirFromPlan). The rep target of DUP, By Exposure comes from the
    // engine's exposure count. The context carries a separate RIR session
    // index so a future RIR model can diverge; today it equals this one.
    final sessionIndex = days % 7;

    // Build a padded sets list that covers at least setCount slots.
    // WES2-manual rows are created with setCount > 0 but sets: const [],
    // so we must not bail out on sets.isEmpty.
    final exSettings =
        exerciseSettings[row.exerciseId] as Map<String, dynamic>?;
    final dupModel = (exSettings?['periodizationModel'] as String?) ?? '';
    final int planCount;
    if (dupModel == 'DUP, By Exposure' || dupModel == 'DUP, By Week') {
      final week1 = (exSettings?['repTargets'] as Map?)?['week1'];
      final sortedInst = (week1 is Map<String, dynamic>)
          ? (week1.entries.where((e) => e.key.startsWith('instance')).toList()
            ..sort((a, b) => a.key.compareTo(b.key)))
          : <MapEntry<String, dynamic>>[];
      final dupRes = ProgressionEngine.resolveDupActiveInstance(
        exerciseId: row.exerciseId,
        exerciseName: row.name,
        blockStartDate: blockStartDate,
        selectedDate: date,
        weekIndex: weekIndex,
        sorted: sortedInst,
        plannedCountBefore: 0,
        byWeek: dupModel == 'DUP, By Week',
      );
      final dupRaw = dupRes?.raw ?? '';
      final dupMatch = RegExp(r'[xX]\s*(\d+)').firstMatch(dupRaw.trim());
      planCount =
          (dupMatch != null ? int.tryParse(dupMatch.group(1)!) : null) ?? 0;
    } else if (dupModel == 'DUP, Signature') {
      final ds = (exSettings?['defaultSets'] as num?)?.toInt();
      planCount = (ds != null && ds > 0) ? ds : 0;
    } else {
      planCount = _targetSetCountForSession(
        exSettings: exSettings,
        weekIndex: weekIndex,
        sessionIndex: sessionIndex,
      );
    }
    return Wes2RowHintContext(
      service: this,
      row: row,
      uid: uid,
      date: date,
      weekIndex: weekIndex,
      sessionIndex: sessionIndex,
      rirSessionIndex: sessionIndex,
      planCount: planCount,
      exSettings: exSettings,
      effectiveCount: _resolveEffectiveSetCount(row, planCount),
      isTimed: PeriodizationModelUtils.isTimedExercise(
          id: row.exerciseId, name: row.name),
      isWeightedTimed:
          PeriodizationModelUtils.isWeightedTimedExercise(id: row.exerciseId),
    );
  }

  @override
  List<Wes2ExerciseRow> computeAllHints({
    required List<Wes2ExerciseRow> rows,
    required String blockId,
    required String uid,
    required DateTime date,
  }) {
    return rows
        .map((r) =>
            computeRowHints(row: r, blockId: blockId, uid: uid, date: date))
        .toList();
  }

  // ── Private helpers ────────────────────────────────────────────────────────

  /// Computes Set 1 hints with full priority chain:
  ///   1. Resolve actual/BB3 constraints for each field.
  ///   2. Try BB3HintService (history path) — solves sibling hints around
  ///      constraints while preserving the day's progression target E1RM.
  ///   3. Closest-E1RM candidate selection when weight was re-derived under a
  ///      reps or RIR constraint (prevents nearest-increment bias).
  ///   4. Fill any fields still missing after step 2/3 from plan/default values.
  ///
  /// BB3 fields with an explicit non-null hintValue are treated as constraints.
  /// BB3 fields with origin=bb3Hint but hintValue=null (BB3 had no planned value)
  /// are NOT locked — model hints may still fill them.
  ///
  /// Always returns a set; never returns null.
  Wes2SetState _computeSet1Hints({
    E1rmFormula formula = E1rmFormula.goodlift,
    required Wes2ExerciseRow row,
    required Wes2SetState set,
    required int weekIndex,
    required int sessionIndex,
    required DateTime date,
    required String uid,
    double? Function()? pureSet1E1rm,
    int? rirSessionIndex,
    int? exposurePosition,
  }) {
    final int rirIdx = rirSessionIndex ?? sessionIndex;
    final exSettings =
        exerciseSettings[row.exerciseId] as Map<String, dynamic>?;
    final bool bb3Prescribed = _isBb3Locked(set.weight) ||
        _isBb3Locked(set.reps) ||
        _isBb3Locked(set.rir);

    // Per-field constraints: user actual > BB3 explicit hint (non-null) > null.
    final constrainedWeight = _constraintWeight(set);
    final constrainedReps = _constraintReps(set);
    final constrainedRir = _constraintRir(set);

    if (Wes2HintTrace.enabled) {
      // Cause C/D probe: count history rows matching by exact id vs by exact
      // name BEFORE the engine runs. byNameOnly > 0 with byId == 0 means the
      // history exists under the name key but not this exerciseId — Top Sets
      // would show it while the id-keyed hint path can miss it.
      int histById = 0, histByNameOnly = 0;
      for (final w in PeriodizationModelUtils.savedWorkoutsList) {
        final exs = w['exercises'];
        if (exs is! List) continue;
        for (final ex in exs) {
          if (ex is! Map) continue;
          final exId = (ex['exerciseId'] ?? ex['id'] ?? '').toString().trim();
          final exName = (ex['name'] ?? '').toString().trim();
          if (exId.isNotEmpty && exId == row.exerciseId) {
            histById++;
          } else if (exName.isNotEmpty && exName == row.name) {
            histByNameOnly++;
          }
        }
      }
      final tops = PeriodizationModelUtils.topSetsByExercise;
      Wes2HintTrace.log(
          'set1',
          'enter "${row.name}" wk=$weekIndex sess=$sessionIndex '
          'savedList=${PeriodizationModelUtils.savedWorkoutsList.length} '
          'settings=${exSettings != null} '
          'cw=$constrainedWeight cr=$constrainedReps crir=$constrainedRir '
          'histById=$histById histByNameOnly=$histByNameOnly'
          '${histById == 0 && histByNameOnly > 0 ? ' ⚠️ NAME-ONLY(C)' : ''} '
          'topsById=${tops.containsKey(row.exerciseId)} '
          'topsByName=${tops.containsKey(row.name)}',
          exerciseId: row.exerciseId);
      if (PeriodizationModelUtils.savedWorkoutsList.isEmpty) {
        Wes2HintTrace.log(
            'set1',
            '⚠️ savedWorkoutsList EMPTY(E?) → history path skipped entirely, '
            'plan/default hints only',
            exerciseId: row.exerciseId);
      }
    }

    final bool isTimed = PeriodizationModelUtils.isTimedExercise(
        id: row.exerciseId, name: row.name);
    final bool isWeightedTimed =
        PeriodizationModelUtils.isWeightedTimedExercise(id: row.exerciseId);
    // true = repsHint came from plan (rep units) → needs × 5 for timed display.
    // false = repsHint came from history (already seconds) → no conversion.
    bool repsHintFromPlan = false;

    // Plan-level values used as fallback when neither BB3 nor model fills a field.
    var planReps = BB3PlannedExerciseService.getRepTargetForSet(
      exSettings: exSettings,
      weekIndex: weekIndex,
      sessionIndex: sessionIndex,
      setIndex: 0,
    );
    // DUP Signature: override planReps with history-aware rep target from exerciseSettings.
    int? dupSigReps;
    if (exSettings?['periodizationModel'] == 'DUP, Signature') {
      dupSigReps = _computeDupSignatureReps(
          exSettings, weekIndex, row.exerciseId, row.name, date);
      if (dupSigReps != null) planReps = dupSigReps;
    }
    final planRir = BB3PlannedExerciseService.getRirFromPlan(
      exSettings: exSettings,
      weekIndex: weekIndex,
      sessionIndex: rirIdx,
      setNumber: 1,
    );

    // Effective reps/RIR used to compute a default weight hint.
    // Constraint wins over plan, plan wins over hard fallback.
    final repsForWeight = constrainedReps ?? (planReps > 0 ? planReps : 8);
    final rirForWeight = constrainedRir ?? (planRir > 0 ? planRir : 2.0);

    if (!formula.supports(repsForWeight, rirForWeight)) return set;

    // BB3-implied target E1RM: weight+reps locked (plus RIR when also locked).
    // Bodyweight-aware; used as priority target over history when BB3 has
    // prescribed this set. Placed after rirForWeight so fallbackRir is available.
    final bb3SetTarget = _bb3ImpliedSetTargetE1rm(set, rirForWeight, row, date, formula: formula);

    double? weightHint;
    int? repsHint;
    double? rirHint;

    // ── History path ──────────────────────────────────────────────────────────
    // BB3HintService wraps ProgressionEngine and solves all three fields around
    // the provided constraints, preserving the day's target E1RM.
    // When hint.isEmpty (engine failed), fall through to plan-based defaults.
    if (PeriodizationModelUtils.savedWorkoutsList.isNotEmpty) {
      // BW exercises store display-added load in constrainedWeight; convert to
      // absolute before passing to BB3HintService so reps solve at the correct
      // total load. BB3HintService._wHint() already converts weightDisplay back
      // to display-added, so no second conversion is needed on the result.
      final isBw = PeriodizationModelUtils.isBodyweightExercise(
          id: row.exerciseId, name: row.name, type: row.exerciseType);
      final constrainedWeightForEngine = isBw && constrainedWeight != null
          ? PeriodizationModelUtils.toAbsoluteWeight(
              uid: uid,
              displayAddedKg: constrainedWeight,
              exerciseId: row.exerciseId,
              exerciseName: row.name,
              exerciseType: row.exerciseType,
              asOfDate: date,
            )
          : constrainedWeight;
      final hint = BB3HintService.getHintsForSet(
        exerciseId: row.exerciseId,
        exerciseName: row.name,
        exerciseType: row.exerciseType,
        fullExerciseSettings: exerciseSettings,
        weekIndex: weekIndex,
        sessionIndex: sessionIndex,
        setIndex: 0,
        blockStartDate: blockStartDate,
        blockEndDate: blockEndDate,
        selectedDate: date,
        uid: uid,
        userWeight: constrainedWeightForEngine,
        userReps: constrainedReps,
        dupSigRep: dupSigReps,
        userRir: constrainedRir,
        rirSessionIndex: rirIdx,
        exposurePosition: exposurePosition,
      );

      if (Wes2HintTrace.enabled) {
        Wes2HintTrace.log(
            'set1',
            hint.isEmpty
                ? '⚠️ BB3HintService EMPTY(D) → falling back to plan/default'
                : 'BB3HintService → w="${hint.weightDisplay}" '
                    'r="${hint.repsDisplay}" rir="${hint.rirDisplay}"',
            exerciseId: row.exerciseId);
      }
      bool weightFromHistory = false;
      if (!hint.isEmpty) {
        // A set carrying a BB3 prescription reads the hint's exact NUMBERS
        // (weightKg / rirValue) so a pound-grid weight or a 1.25 RIR survives
        // unrounded. Ordinary WES2 rows keep origin/main's display-string
        // parsing unchanged (their precision is addressed separately).
        if (bb3Prescribed) {
          if (hint.weightKg != null) {
            weightHint = hint.weightKg;
            weightFromHistory = true;
          }
        } else if (hint.weightDisplay.isNotEmpty) {
          // Weight display may be a range like "95–100"; take the lower bound.
          final clean =
              hint.weightDisplay.split('–').first.split('-').first.trim();
          final parsed = double.tryParse(clean);
          if (parsed != null) {
            weightHint = parsed;
            weightFromHistory = true;
          }
        }
        // For timed exercises, BB3HintService returns the plan rep target (e.g. 9)
        // as repsDisplay — not history seconds. Accepting it here would overwrite
        // the already-converted processedPadded seconds value (e.g. 45). The plan
        // fallback and anchoring block handle timed rep conversion correctly.
        if (hint.repsDisplay.isNotEmpty && !isTimed) {
          repsHint = int.tryParse(hint.repsDisplay);
        }
        if (hint.rirDisplay.isNotEmpty) {
          rirHint = bb3Prescribed && hint.rirValue != null
              ? hint.rirValue
              : double.tryParse(hint.rirDisplay);
        }
      }
      // hint.isEmpty means BB3HintService could not compute; fall through below.

      // ── Closest-E1RM weight candidate selection ───────────────────────────
      // When weight was re-derived under a reps or RIR constraint,
      // rounding to the nearest increment (by weight distance) does not
      // guarantee the resulting E1RM is closest to the day's progression target.
      // Get the unconstrained target E1RM, then generate floor/nearest/ceiling
      // candidates and pick the one whose E1RM is closest to the target.
      if (weightFromHistory &&
          (constrainedReps != null ||
              dupSigReps != null ||
              constrainedRir != null)) {
        final targetE1rm = _getTargetE1rm(
          row: row,
          weekIndex: weekIndex,
          sessionIndex: sessionIndex,
          date: date,
          uid: uid,
          rirSessionIndex: rirIdx,
          exposurePosition: exposurePosition, formula: formula,
        );
        if (targetE1rm != null) {
          final rawWeight = PeriodizationModelUtils.reverseCalculateWeight(
            targetE1RM: targetE1rm,
            reps: repsForWeight,
            rir: rirForWeight, formula: formula,
          );
          final best = _closestE1rmWeight(
            targetE1rm: targetE1rm,
            rawWeight: rawWeight,
            reps: repsForWeight,
            rir: rirForWeight,
            exerciseName: row.name,
            localGrid: PeriodizationModelUtils.gridFromRaw(
              exSettings?['increments'],
            ), formula: formula,
          );
          if (best != null) weightHint = best;
        }
      }
    }

    // A BB3 prescription locks only its own field. There is deliberately no
    // "anchor the reps to the plan" step for a BB3 weight or RIR: the reps the
    // history solve produced above stand, exactly as for the same value typed
    // in WES2. The plan/default fill below only runs when no solve exists.

    // ── Plan/default fallback ─────────────────────────────────────────────────
    // Fill any field that was not resolved by BB3HintService and is not locked
    // by an explicit BB3 hint value.  Fields with origin=bb3Hint but
    // hintValue=null are not locked — BB3 had no planned value for them.

    if (weightHint == null &&
        set.weight.actualValue == null &&
        !_isBb3Locked(set.weight)) {
      // Same identity boundary and same as-of date the engine uses, so this
      // last-resort fill can never disagree with the routed history (a bare
      // name lookup here is what produced 5 kg hints for exercises whose
      // history is stored under an exerciseId).
      final defW = PeriodizationModelUtils.getSuggestedWeightFromRep(
        row.name,
        repsForWeight,
        rirForWeight,
        exerciseId: row.exerciseId,
        grid: PeriodizationModelUtils.gridFromRaw(exSettings?['increments']),
        asOfDate: date,
      );
      if (defW > 0) {
        // Issue 5: PMU _defaultWeightForExercise returns 5 for Machine; override to 6.
        final type = exerciseTypes[row.exerciseId];
        weightHint = (defW == 5.0 && type == 'Machine') ? 6.0 : defW;
        if (Wes2HintTrace.enabled) {
          // The "~5 kg on an exercise with real history" symptom lands here:
          // history produced no weight, so the plan/default path filled it.
          Wes2HintTrace.log(
              'set1',
              '⚠️ DEFAULT-WEIGHT(D): plan/default fallback filled weight '
              'defW=$defW type=$type → weightHint=$weightHint '
              '(reps=$repsForWeight rir=$rirForWeight)',
              exerciseId: row.exerciseId);
        }
      }
    }

    if (repsHint == null &&
        set.reps.actualValue == null &&
        !_isBb3Locked(set.reps) &&
        planReps > 0) {
      repsHint = planReps;
      repsHintFromPlan = true;
    }

    if (rirHint == null &&
        set.rir.actualValue == null &&
        !_isBb3Locked(set.rir) &&
        planRir > 0) {
      rirHint = planRir;
    }

    // Timed exercise adjustments — applied before _applyModelHintToSet:
    // 1. Convert plan-derived rep target to seconds (history value is already seconds).
    // 2. Suppress RIR (meaningless for timed exercises).
    // 3. Suppress weight hint for BW-only timed (weight is never saved).
    if (isTimed) {
      if (repsHint != null && repsHintFromPlan) repsHint = repsHint * 5;
      rirHint = null;
      if (!isWeightedTimed) weightHint = null;
    }

    if (Wes2HintTrace.enabled) {
      Wes2HintTrace.log(
          'set1',
          'final S0 weightHint=$weightHint repsHint=$repsHint '
          'rirHint=$rirHint (planReps=$planReps planRir=$planRir '
          'timed=$isTimed)',
          exerciseId: row.exerciseId);
    }

    Wes2SetState result = _applyModelHintToSet(
      existing: set,
      weightHint: weightHint,
      repsHint: repsHint,
      rirHint: rirHint,
    );

    // Phase 21F: when actual weight + actual reps are both present and RIR is
    // neither typed nor BB3-locked, solve the RIR hint that preserves the
    // progression target E1RM.  BB3-locked RIR is excluded here so its hint
    // value is preserved for the Phase 21C blue cue comparison below.
    // withHint() never touches actualValue, so typing actual RIR still wins.
    // Skipped for timed exercises — RIR has no meaning in timed mode.
    //
    // The same solve runs when weight and reps are constrained by any mix of
    // actuals and BB3 prescriptions: a BB3 value behaves exactly like the same
    // value typed in WES2, so the free RIR is solved against the day's target.
    final bool bothActual =
        set.weight.actualValue != null && set.reps.actualValue != null;
    if (!isTimed &&
        constrainedWeight != null &&
        constrainedReps != null &&
        set.rir.actualValue == null &&
        !_isBb3Locked(set.rir)) {
      final isBw1 = PeriodizationModelUtils.isBodyweightExercise(
          id: row.exerciseId, name: row.name, type: row.exerciseType);

      // Third fallback: the E1RM of this day's PURE Set 1 — the same Set 1
      // computed with no entries at all, in this same pass.
      //
      // It used to read the set's own current hint values, which after the
      // first edit were the previous pass's output: the fallback then drifted
      // with every recalculation and could be contaminated by the athlete's
      // own earlier entries. The pure context depends only on plan, settings
      // and history, so repeated passes agree.
      final double? baselineHintE1rm = pureSet1E1rm?.call();

      final double? dayTarget = _getTargetE1rm(
        row: row,
        weekIndex: weekIndex,
        sessionIndex: sessionIndex,
        date: date,
        uid: uid,
        rirSessionIndex: rirIdx,
        exposurePosition: exposurePosition, formula: formula,
      );
      // Both entered by the athlete: a BB3 prescription on this set still
      // defines the target (unchanged behaviour). Otherwise the constraint
      // IS the prescription, so the day's target applies — identical to the
      // typed path.
      final targetE1rm = bothActual
          ? (bb3SetTarget ?? dayTarget ?? baselineHintE1rm)
          : (dayTarget ?? bb3SetTarget ?? baselineHintE1rm);

      // Convert display-added BW load to absolute before solving.
      final solveWAbs = isBw1
          ? PeriodizationModelUtils.toAbsoluteWeight(
              uid: uid,
              displayAddedKg: constrainedWeight,
              exerciseId: row.exerciseId,
              exerciseName: row.name,
              exerciseType: row.exerciseType,
              asOfDate: date,
            )
          : constrainedWeight;

      final solved = targetE1rm != null
          ? _solveRirForTargetE1rm(
              targetE1rm: targetE1rm,
              weight: solveWAbs,
              reps: constrainedReps, formula: formula,
            )
          : null;
      if (solved != null) {
        result = result.copyWith(
          rir: result.rir.withHint(solved, FieldOrigin.modelHint),
        );
      }
    }

    // Phase 21C: BB3-override locked-field cue flags (Set 1).
    // Each cue fires only when BOTH of the following hold:
    //   (a) the field has no WES2 actual and carries a BB3 explicit hint, AND
    //   (b) at least one relevant sibling field has a current WES2 actual that
    //       changes the solve context (so the conflict is user-driven, not just
    //       a static model-vs-BB3 difference).
    // Flags are display-only; no hint values or Firestore are affected.
    bool weightCue = false;
    bool repsCue = false;
    bool rirCue = false;

    final weightBb3Only =
        set.weight.actualValue == null && _isBb3Locked(set.weight);
    final repsBb3Only = set.reps.actualValue == null && _isBb3Locked(set.reps);
    final rirBb3Only = set.rir.actualValue == null && _isBb3Locked(set.rir);

    // Compute target E1RM once if any cue may fire.
    double? targetE1rmForCue;
    final needsE1rm = (weightBb3Only &&
            (set.reps.actualValue != null || set.rir.actualValue != null)) ||
        (repsBb3Only &&
            (set.weight.actualValue != null || set.rir.actualValue != null)) ||
        (rirBb3Only &&
            set.weight.actualValue != null &&
            set.reps.actualValue != null);
    if (needsE1rm) {
      targetE1rmForCue = bb3SetTarget;
      if (targetE1rmForCue == null &&
          PeriodizationModelUtils.savedWorkoutsList.isNotEmpty) {
        targetE1rmForCue = _getTargetE1rm(
          row: row,
          weekIndex: weekIndex,
          sessionIndex: sessionIndex,
          date: date,
          uid: uid,
          rirSessionIndex: rirIdx,
          exposurePosition: exposurePosition, formula: formula,
        );
      }
    }

    // Weight cue: requires a sibling reps or RIR actual to change the solve.
    if (weightBb3Only &&
        (set.reps.actualValue != null || set.rir.actualValue != null) &&
        targetE1rmForCue != null) {
      final rawFreeW = PeriodizationModelUtils.reverseCalculateWeight(
        targetE1RM: targetE1rmForCue,
        reps: repsForWeight,
        rir: rirForWeight, formula: formula,
      );
      if (rawFreeW > 0) {
        final freeW = _closestE1rmWeight(
          targetE1rm: targetE1rmForCue,
          rawWeight: rawFreeW,
          reps: repsForWeight,
          rir: rirForWeight,
          exerciseName: row.name, formula: formula,
        );
        if (freeW != null && (freeW - set.weight.hintValue!).abs() >= 0.25) {
          weightCue = true;
        }
      }
    }

    // Reps cue: requires a sibling weight or RIR actual to change the solve.
    // constrainedWeight may be an actual or a BB3 hint; the gate above ensures
    // at least one sibling actual is present, so the context is user-driven.
    if (repsBb3Only &&
        (set.weight.actualValue != null || set.rir.actualValue != null) &&
        targetE1rmForCue != null &&
        constrainedWeight != null) {
      final freeD = PeriodizationModelUtils.reverseCalculateReps(
        targetE1RM: targetE1rmForCue,
        weight: constrainedWeight,
        baseWeight: constrainedWeight,
        rir: rirForWeight, formula: formula,
      );
      final freeR = freeD.round();
      if (freeR > 0 && (freeR - set.reps.hintValue!).abs() >= 1) {
        repsCue = true;
      }
    }

    // RIR cue: requires both weight and reps actuals.
    // Uses free solved RIR (not planRir) — the difference must be caused by the
    // user's actual weight + reps, not by a static plan-vs-BB3 discrepancy.
    if (rirBb3Only &&
        set.weight.actualValue != null &&
        set.reps.actualValue != null &&
        targetE1rmForCue != null) {
      final freeSolvedRir = _solveRirForTargetE1rm(
        targetE1rm: targetE1rmForCue,
        weight: set.weight.actualValue!,
        reps: set.reps.actualValue!, formula: formula,
      );
      if (freeSolvedRir != null &&
          (freeSolvedRir - set.rir.hintValue!).abs() >= 0.5) {
        rirCue = true;
      }
    }

    result = result.copyWith(
      weightLockedByBb3OverrideCue: weightCue,
      repsLockedByBb3OverrideCue: repsCue,
      rirLockedByBb3OverrideCue: rirCue,
    );

    return result;
  }

  /// Gets the unconstrained progression target E1RM for the day.
  /// Calls BB3HintService with no user overrides to obtain the baseline hints,
  /// then derives E1RM from them.  Returns null when history is absent or the
  /// engine cannot produce a valid result.
  double? _getTargetE1rm({
    E1rmFormula formula = E1rmFormula.goodlift,
    required Wes2ExerciseRow row,
    required int weekIndex,
    required int sessionIndex,
    required DateTime date,
    required String uid,
    int? rirSessionIndex,
    int? exposurePosition,
  }) {
    if (PeriodizationModelUtils.savedWorkoutsList.isEmpty) return null;
    final baseline = BB3HintService.getHintsForSet(
      exerciseId: row.exerciseId,
      exerciseName: row.name,
      exerciseType: row.exerciseType,
      fullExerciseSettings: exerciseSettings,
      weekIndex: weekIndex,
      sessionIndex: sessionIndex,
      setIndex: 0,
      blockStartDate: blockStartDate,
      blockEndDate: blockEndDate,
      selectedDate: date,
      uid: uid,
      rirSessionIndex: rirSessionIndex,
      exposurePosition: exposurePosition,
      // No constraints — pure baseline to extract the day's target E1RM.
    );
    if (baseline.isEmpty) return null;
    final cleanW =
        baseline.weightDisplay.split('–').first.split('-').first.trim();
    final w = double.tryParse(cleanW);
    final r = double.tryParse(baseline.repsDisplay);
    final rir = double.tryParse(baseline.rirDisplay) ?? 0.0;
    if (w == null || r == null || w <= 0 || r <= 0) return null;
    return PeriodizationModelUtils.calculateE1RM(w, r, rir, formula: formula);
  }

  /// Computes Set N (N ≥ 2, setIdx ≥ 1) hints using the WES drop-off cascade.
  ///
  /// Previous set resolved values drive the target E1RM:
  ///   targetE1RM = clamp(prevE1RM − gatedDrop, 1.0, 9999.0)
  ///
  /// RIR priority: actual > BB3 explicit hint > rirPlan set-specific > 0.0 fallback.
  /// Fields with BB3 locks or actuals are left untouched via _mergeDouble/_mergeInt.
  Wes2SetState _computeSetNHints({
    E1rmFormula formula = E1rmFormula.goodlift,
    required Wes2ExerciseRow row,
    required Wes2SetState set,
    required Wes2SetState prevSet,
    required int setIdx,
    required int planCount,
    required Map<String, dynamic>? exSettings,
    required int weekIndex,
    required int sessionIndex,
    required DateTime date,
  }) {
    final prevWeight = prevSet.weight.actualValue ?? prevSet.weight.hintValue;
    final prevReps = prevSet.reps.actualValue ?? prevSet.reps.hintValue;

    // Timed exercises are resolved FIRST. An unweighted plank has no weight by
    // design, so the ordinary "previous set unresolved" guard below used to
    // discard it before the seconds could propagate at all.
    final bool isTimedEarly = PeriodizationModelUtils.isTimedExercise(
        id: row.exerciseId, name: row.name);
    if (isTimedEarly) {
      final bool isWeightedTimedEarly =
          PeriodizationModelUtils.isWeightedTimedExercise(id: row.exerciseId);
      final repsHintSec =
          (!_isBb3Locked(set.reps) && set.reps.actualValue == null)
              ? prevReps
              : null;
      final weightHintFwd = (isWeightedTimedEarly &&
              !_isBb3Locked(set.weight) &&
              set.weight.actualValue == null)
          ? prevWeight
          : null;
      if (Wes2HintTrace.enabled) {
        Wes2HintTrace.log(
            'setN',
            'S$setIdx timed: seconds=$repsHintSec weight=$weightHintFwd '
            '(weighted=$isWeightedTimedEarly)',
            exerciseId: row.exerciseId);
      }
      if (repsHintSec == null && weightHintFwd == null) return set;
      return _applyModelHintToSet(
        existing: set,
        weightHint: weightHintFwd,
        repsHint: repsHintSec,
        rirHint: null,
      );
    }

    if (prevWeight == null || prevReps == null) {
      if (Wes2HintTrace.enabled) {
        Wes2HintTrace.log(
            'setN',
            'S$setIdx skip: prev set unresolved '
            '(prevW=$prevWeight prevR=$prevReps) — no cascade for this set',
            exerciseId: row.exerciseId);
      }
      return set;
    }

    final prevRir = prevSet.rir.actualValue ?? prevSet.rir.hintValue ?? 0.0;

    // Local increment grid from this exercise's own settings (exerciseId-keyed),
    // matching the Engine and BB3HintService snapping convention.
    final _sNGrid =
        PeriodizationModelUtils.gridFromRaw(exSettings?['increments']);
    double _sNSnap(double t) => _sNGrid.snap(t);

    // Bodyweight exercises store display-added load; E1RM math needs absolute load.
    final isBw = PeriodizationModelUtils.isBodyweightExercise(
        id: row.exerciseId, name: row.name, type: row.exerciseType);

    final prevWeightAbs = isBw
        ? PeriodizationModelUtils.toAbsoluteWeight(
            uid: uid,
            displayAddedKg: prevWeight,
            exerciseId: row.exerciseId,
            exerciseName: row.name,
            exerciseType: row.exerciseType,
            asOfDate: date,
          )
        : prevWeight;
    final prevE1rm = PeriodizationModelUtils.calculateE1RM(
      prevWeightAbs,
      prevReps.toDouble(),
      prevRir, formula: formula,
    );
    if (prevE1rm <= 0) {
      if (Wes2HintTrace.enabled) {
        Wes2HintTrace.log('setN', 'S$setIdx skip: prevE1rm=$prevE1rm ≤ 0',
            exerciseId: row.exerciseId);
      }
      return set;
    }

    final group = _dropGroup(row.name, exSettings);
    final rawDrop = _rawDropFor(group, setIdx);
    final drop = _gatedDrop(rawDrop, prevRir);
    final cascadeTarget = (prevE1rm - drop).clamp(1.0, 9999.0);
    if (Wes2HintTrace.enabled) {
      Wes2HintTrace.log(
          'setN',
          'S$setIdx prev(w=$prevWeight r=$prevReps rir=$prevRir '
          'e1rm=${prevE1rm.toStringAsFixed(2)}) group=$group '
          'rawDrop=$rawDrop gatedDrop=$drop '
          'cascadeTarget=${cascadeTarget.toStringAsFixed(2)}',
          exerciseId: row.exerciseId);
    }

    // RIR precedence: actual > BB3 explicit > rirPlan > 0.0 fallback.
    final constrainedRir = _constraintRir(set);
    final planRir = BB3PlannedExerciseService.getRirFromPlan(
      exSettings: exSettings,
      weekIndex: weekIndex,
      sessionIndex: sessionIndex,
      setNumber: setIdx + 1,
    );
    // Change 4: extra added sets (beyond the planned set count) inherit the most
    // recent set's RIR. Priority: prev actual RIR > prev RIR hint > plan/model.
    // Scope is strictly setIdx >= planCount so planned sets keep their own RIR.
    // The inherited value is stored as a hint (modelHint origin) — never an
    // actual — so it stays editable, is never BB3-locked, and (per Change 3) does
    // not grant a later weight increase. Planned sets are unaffected: their
    // effectivePlanRir reduces to the original planRir-based fallback.
    final bool isExtraSet = setIdx >= planCount;
    final double? inheritedRir =
        isExtraSet ? (prevSet.rir.actualValue ?? prevSet.rir.hintValue) : null;
    final double? effectivePlanRir =
        inheritedRir ?? (planRir > 0 ? planRir : null);
    final thisRir = constrainedRir ?? effectivePlanRir ?? 0.0;
    // Emit RIR hint only when neither actual nor BB3 holds the field.
    final rirHint = constrainedRir == null ? effectivePlanRir : null;

    // BB3-implied target wins when BB3 has prescribed this set; cascade is fallback.
    final bb3ImpliedTarget = _bb3ImpliedSetTargetE1rm(set, thisRir, row, date, formula: formula);
    final targetE1rm = bb3ImpliedTarget ?? cascadeTarget;

    final cwt = _constraintWeight(set);
    final creps = _constraintReps(set);
    if (creps != null && !formula.supports(creps, thisRir)) return set;
    if (Wes2HintTrace.enabled) {
      Wes2HintTrace.log(
          'setN',
          'S$setIdx targetE1rm=${targetE1rm.toStringAsFixed(2)} '
          'source=${bb3ImpliedTarget != null ? 'bb3Implied' : 'cascade'} '
          'constrainedWeight=$cwt constrainedReps=$creps '
          'constrainedRir=$constrainedRir thisRir=$thisRir '
          'planRir=$planRir extraSet=$isExtraSet',
          exerciseId: row.exerciseId);
    }

    double? weightHint;
    int? repsHint;

    // ── Set 2+ bounded weight × reps candidate search ────────────────────────
    // Both weight and reps are legitimate tools for hitting this set's target
    // E1RM, and neither is preferred a priori. Build a small legal candidate
    // space for each free field and pick the pairing with the smallest absolute
    // E1RM error. See Wes2SetNSolver for the candidate bounds and tie ladder.
    // When that still misses by more than Wes2SetNSolver.e1rmToleranceKg, a
    // GENERATED weight may go lower; an entered or BB3-locked one never moves.
    //
    // Display-added vs absolute: candidates, bounds and tie-breakers all live in
    // display units; only E1RM scoring converts, through toAbs below.
    double toAbs(double displayWeight) => isBw
        ? PeriodizationModelUtils.toAbsoluteWeight(
            uid: uid,
            displayAddedKg: displayWeight,
            exerciseId: row.exerciseId,
            exerciseName: row.name,
            exerciseType: row.exerciseType,
            asOfDate: date,
          )
        : displayWeight;

    // Preferred rep centre: what this set's LIVE target implies at the weight
    // the search is anchored on — never this set's own previous output, and
    // never the planned rep target, which is unrelated to the live target.
    // See [Wes2SetNSolver.centre] for the fallbacks and their reporting.
    final double? centreWeightAbs = cwt != null
        ? toAbs(cwt)
        : (() {
            final double? w0 = _sNGrid.previousOrSame(prevWeight);
            return w0 == null ? null : toAbs(w0);
          })();
    final Wes2SetNCentre centre = Wes2SetNSolver.centre(
      constrainedReps: creps,
      targetE1rm: targetE1rm,
      absoluteWeight: centreWeightAbs,
      thisRir: thisRir,
      fallbackReps: prevReps > 0 ? prevReps : null, formula: formula,
    );
    final int preferredRep = centre.rep;

    if (cwt != null && creps != null) {
      // Both locked — nothing to compute.
    } else if (creps != null) {
      // Reps locked → search only the legal generated weights at those reps.
      final weights = Wes2SetNSolver.weightCandidates(
        previousResolvedDisplayWeight: prevWeight,
        previousActualRir: prevSet.rir.actualValue,
        grid: _sNGrid,
        keepCandidate: (w) => toAbs(w) > 0,
      );
      final choice = Wes2SetNSolver.chooseExpandingDown(
        targetE1rm: targetE1rm,
        weightCandidates: weights,
        repCandidates: <int>[creps],
        thisRir: thisRir,
        preferredRep: creps,
        previousResolvedDisplayWeight: prevWeight,
        grid: _sNGrid,
        keepCandidate: (w) => toAbs(w) > 0,
        toAbsolute: toAbs, formula: formula,
      );
      if (choice != null) weightHint = choice.weight;
    } else if (cwt != null) {
      // Weight locked (user actual or BB3) → search only reps at that weight.
      // The previous-set cap deliberately does NOT apply here: the athlete is
      // allowed to enter a heavier load than the set before by hand.
      if (!_isBb3Locked(set.reps) && set.reps.actualValue == null) {
        final choice = Wes2SetNSolver.choose(
          targetE1rm: targetE1rm,
          weightCandidates: <double>[cwt],
          repCandidates:
              Wes2SetNSolver.repCandidates(preferredRep: preferredRep),
          thisRir: thisRir,
          preferredRep: preferredRep,
          previousResolvedDisplayWeight: prevWeight,
          toAbsolute: toAbs, formula: formula,
        );
        if (choice != null) repsHint = choice.reps;
      }
    } else {
      // Both free → full joint search. A typed RIR on THIS set fixes thisRir but
      // leaves weight and reps free to adapt together; it no longer pins the old
      // rep hint in place.
      final weights = Wes2SetNSolver.weightCandidates(
        previousResolvedDisplayWeight: prevWeight,
        previousActualRir: prevSet.rir.actualValue,
        grid: _sNGrid,
        keepCandidate: (w) => toAbs(w) > 0,
      );
      final choice = Wes2SetNSolver.chooseExpandingDown(
        targetE1rm: targetE1rm,
        weightCandidates: weights,
        repCandidates: Wes2SetNSolver.repCandidates(preferredRep: preferredRep),
        thisRir: thisRir,
        preferredRep: preferredRep,
        previousResolvedDisplayWeight: prevWeight,
        grid: _sNGrid,
        keepCandidate: (w) => toAbs(w) > 0,
        toAbsolute: toAbs, formula: formula,
      );
      if (choice != null) {
        weightHint = choice.weight;
        repsHint = choice.reps;
      }
    }

    if (Wes2HintTrace.enabled) {
      Wes2HintTrace.log(
          'setN',
          'S$setIdx solver preferredRep=$preferredRep '
          'centreSource=${centre.source.name} '
          'mayIncrease=${Wes2SetNSolver.mayIncrease(prevSet.rir.actualValue)} '
          '→ w=$weightHint r=$repsHint',
          exerciseId: row.exerciseId);
    }

    // Cap an upward weight suggestion against the previous set's resolved weight
    // unless the previous set's ACTUAL RIR > 2.5. Applied after model
    // calculation + increment snapping; weight-locked / BB3-locked branches keep
    // weightHint null so this is a no-op for them. A manually typed actual weight
    // lives in set.weight.actualValue and is never touched here.
    final proposedWeightBeforeCap = weightHint;
    weightHint = _capWeightToPrevSet(
      proposed: weightHint,
      prevSet: prevSet,
      validWeights: const <double>[],
      grid: _sNGrid,
    );
    if (Wes2HintTrace.enabled) {
      Wes2HintTrace.log(
          'setN',
          'S$setIdx proposed w=$proposedWeightBeforeCap r=$repsHint '
          'rir=$rirHint → afterCap w=$weightHint'
          '${proposedWeightBeforeCap != weightHint ? ' (CAP APPLIED, prevResolved=${prevSet.weight.actualValue ?? prevSet.weight.hintValue} prevActualRir=${prevSet.rir.actualValue})' : ''}',
          exerciseId: row.exerciseId);
    }

    Wes2SetState result = _applyModelHintToSet(
      existing: set,
      weightHint: weightHint,
      repsHint: repsHint,
      rirHint: rirHint,
    );

    // Phase 21F: solve RIR when both actuals present and RIR is not BB3-locked.
    // BB3-locked RIR is preserved for the 21C cue below.
    // BW: convert display-added actual to absolute for E1RM math.
    if (set.weight.actualValue != null &&
        set.reps.actualValue != null &&
        set.rir.actualValue == null &&
        !_isBb3Locked(set.rir)) {
      final solveWAbs = isBw
          ? PeriodizationModelUtils.toAbsoluteWeight(
              uid: uid,
              displayAddedKg: set.weight.actualValue!,
              exerciseId: row.exerciseId,
              exerciseName: row.name,
              exerciseType: row.exerciseType,
              asOfDate: date,
            )
          : set.weight.actualValue!;
      final solved = _solveRirForTargetE1rm(
        targetE1rm: targetE1rm,
        weight: solveWAbs,
        reps: set.reps.actualValue!, formula: formula,
      );
      if (solved != null) {
        result = result.copyWith(
          rir: result.rir.withHint(solved, FieldOrigin.modelHint),
        );
      }
    }

    // Phase 21C: BB3-override locked-field cue flags (Set N).
    // Same "offending actual" gate as Set 1 — cue fires only when a current
    // WES2 actual in a relevant sibling is causing the conflict.
    bool weightCue = false;
    bool repsCue = false;
    bool rirCue = false;

    final weightBb3OnlyN =
        set.weight.actualValue == null && _isBb3Locked(set.weight);
    final repsBb3OnlyN = set.reps.actualValue == null && _isBb3Locked(set.reps);
    final rirBb3OnlyN = set.rir.actualValue == null && _isBb3Locked(set.rir);

    // Weight/reps cues share the unconstrained (free) computation.
    final needsFreeN = (weightBb3OnlyN &&
            (set.reps.actualValue != null || set.rir.actualValue != null)) ||
        (repsBb3OnlyN &&
            (set.weight.actualValue != null || set.rir.actualValue != null));
    if (needsFreeN) {
      // Weight cue: free reps at prevWeightAbs → free weight at targetE1rm.
      if (weightBb3OnlyN &&
          (set.reps.actualValue != null || set.rir.actualValue != null)) {
        final freeD = PeriodizationModelUtils.reverseCalculateReps(
          targetE1RM: targetE1rm,
          weight: prevWeightAbs,
          baseWeight: prevWeightAbs,
          rir: thisRir, formula: formula,
        );
        final freeRepInt = freeD.round();
        final rawFreeW = PeriodizationModelUtils.reverseCalculateWeight(
          targetE1RM: targetE1rm,
          reps: freeRepInt,
          rir: thisRir, formula: formula,
        );
        if (rawFreeW > 0) {
          final freeW = _sNSnap(rawFreeW);
          if ((freeW - set.weight.hintValue!).abs() >= 0.25) {
            weightCue = true;
          }
        }
      }

      // Reps cue: anchored at actual weight when present (absolute for BW).
      if (repsBb3OnlyN &&
          (set.weight.actualValue != null || set.rir.actualValue != null)) {
        final anchorW = set.weight.actualValue ?? prevWeight;
        final anchorWAbs = isBw
            ? PeriodizationModelUtils.toAbsoluteWeight(
                uid: uid,
                displayAddedKg: anchorW,
                exerciseId: row.exerciseId,
                exerciseName: row.name,
                exerciseType: row.exerciseType,
                asOfDate: date,
              )
            : anchorW;
        final freeRepForCue = PeriodizationModelUtils.reverseCalculateReps(
          targetE1RM: targetE1rm,
          weight: anchorWAbs,
          baseWeight: anchorWAbs,
          rir: thisRir, formula: formula,
        ).round();
        if (freeRepForCue > 0 && (freeRepForCue - set.reps.hintValue!).abs() >= 1) {
          repsCue = true;
        }
      }
    }

    // RIR cue: requires both actuals; uses free solved RIR, not planRir.
    // BW: convert display-added actual to absolute for E1RM solve.
    if (rirBb3OnlyN &&
        set.weight.actualValue != null &&
        set.reps.actualValue != null) {
      final solveWAbs = isBw
          ? PeriodizationModelUtils.toAbsoluteWeight(
              uid: uid,
              displayAddedKg: set.weight.actualValue!,
              exerciseId: row.exerciseId,
              exerciseName: row.name,
              exerciseType: row.exerciseType,
              asOfDate: date,
            )
          : set.weight.actualValue!;
      final freeSolvedRir = _solveRirForTargetE1rm(
        targetE1rm: targetE1rm,
        weight: solveWAbs,
        reps: set.reps.actualValue!, formula: formula,
      );
      if (freeSolvedRir != null &&
          (freeSolvedRir - set.rir.hintValue!).abs() >= 0.5) {
        rirCue = true;
      }
    }

    result = result.copyWith(
      weightLockedByBb3OverrideCue: weightCue,
      repsLockedByBb3OverrideCue: repsCue,
      rirLockedByBb3OverrideCue: rirCue,
    );

    return result;
  }

  /// Picks the valid-increment weight whose E1RM is closest to [targetE1rm].
  /// Evaluates the nearest rounded increment plus one step below and one above,
  /// returning the candidate with the smallest absolute E1RM difference.
  ///
  /// [localGrid] is the exerciseId-keyed increment lattice from the caller's
  /// exSettings.  When supplied it is used for all snapping; when null the call
  /// falls back to the global name-based PMU helper.  The lattice is unbounded,
  /// so this stays correct above the old 100-position list ceiling.
  static double? _closestE1rmWeight({
    E1rmFormula formula = E1rmFormula.goodlift,
    required double targetE1rm,
    required double rawWeight,
    required int reps,
    required double rir,
    required String exerciseName,
    IncrementGrid? localGrid,
  }) {
    if (targetE1rm <= 0 || rawWeight <= 0) return null;

    final IncrementGrid grid = localGrid ??
        PeriodizationModelUtils.gridForExercise(exerciseName);

    // The real neighbours of the snapped weight — one valid step below, the
    // snapped weight itself, one valid step above — never a synthesised
    // `nearest ± step`, which can miss the grid when spacing is non-uniform.
    final candidates = grid.neighborhood(rawWeight);

    double? bestW;
    double bestDiff = double.infinity;
    for (final w in candidates) {
      final e1rm =
          PeriodizationModelUtils.calculateE1RM(w, reps.toDouble(), rir, formula: formula);
      if (e1rm <= 0) continue;
      final diff = (e1rm - targetE1rm).abs();
      if (diff < bestDiff) {
        bestDiff = diff;
        bestW = w;
      }
    }
    return bestW;
  }

  /// Caps a generated [proposed] weight hint so a set after Set 1 never exceeds
  /// the immediately preceding set's resolved weight unless that previous set
  /// has an ACTUAL entered RIR strictly greater than 2.5.
  ///
  /// Resolved previous weight = prev actual weight ?? prev weight hint.
  /// Permission to increase comes only from [prevSet].rir.actualValue > 2.5 —
  /// a hinted/planned RIR or an absent RIR never permits an increase.
  ///
  /// When capping, returns the greatest valid configured increment that does not
  /// exceed the previous resolved weight (floor-snap). An on-grid previous hint
  /// floor-snaps to itself; a manually entered off-grid previous actual snaps
  /// down to the highest valid increment ≤ it, so the cap never produces an
  /// off-grid model hint and snapping can never push the value back above the cap.
  ///
  /// Returns [proposed] unchanged when it is null, when there is no previous
  /// resolved weight, when it does not exceed the cap, or when an increase is
  /// permitted. Operates in the same units as [proposed] (display-added for BW).
  static double? _capWeightToPrevSet({
    required double? proposed,
    required Wes2SetState prevSet,
    required List<double> validWeights,
    IncrementGrid? grid,
  }) {
    if (proposed == null) return null;
    final prevResolved = prevSet.weight.actualValue ?? prevSet.weight.hintValue;
    if (prevResolved == null) return proposed;
    final prevActualRir = prevSet.rir.actualValue;
    final mayIncrease = prevActualRir != null && prevActualRir > 2.5;
    if (mayIncrease) return proposed;
    if (proposed <= prevResolved + 1e-9) return proposed;
    // Cap active: floor-snap to the highest valid increment ≤ prevResolved.
    // Computed on the lattice, so a cap above the old 247.5 kg list ceiling no
    // longer collapses to that ceiling.
    if (grid == null && validWeights.isEmpty) return prevResolved;
    final lattice = grid ?? IncrementGrid.fromWeights(validWeights);
    // If no grid value is ≤ the cap, fall back to the cap itself rather than
    // ever returning an above-cap value.
    return lattice.previousOrSame(prevResolved) ?? prevResolved;
  }

  /// Test-only entry point for the Change 3 weight cap rule. Forwards to
  /// [_capWeightToPrevSet] so the boundary/floor-snap behaviour can be unit
  /// tested without exercising the full Firestore-backed cascade.
  @visibleForTesting
  static double? debugCapWeightToPrevSet({
    required double? proposed,
    required Wes2SetState prevSet,
    required List<double> validWeights,
  }) =>
      _capWeightToPrevSet(
        proposed: proposed,
        prevSet: prevSet,
        validWeights: validWeights,
      );

  /// Applies model hints to a single set.
  /// Priority: explicit BB3 hint (non-null hintValue) > model hint > empty.
  /// Stale model hints are cleared when recompute returns no hint.
  static Wes2SetState _applyModelHintToSet({
    required Wes2SetState existing,
    required double? weightHint,
    required int? repsHint,
    required double? rirHint,
  }) {
    return existing.copyWith(
      weight: _mergeDouble(existing.weight, weightHint),
      reps: _mergeInt(existing.reps, repsHint),
      rir: _mergeDouble(existing.rir, rirHint),
    );
  }

  /// True only when a BB3 hint explicitly provides a non-null value for this field.
  /// Uses [hintOrigin] (not [origin]) so the lock survives actual save/clear cycles —
  /// [origin] reflects how the actual was set, not where the hint came from.
  static bool _isBb3Locked<T extends Object>(Wes2FieldState<T> f) =>
      f.hintOrigin == FieldOrigin.bb3Hint && f.hintValue != null;

  /// Returns the E1RM implied by BB3's explicit hints when weight+reps are
  /// BB3-locked.  If RIR is also BB3-locked, uses it; otherwise uses
  /// [fallbackRir].  Handles partial locks (weight+reps only) in addition to
  /// full three-field locks.  Bodyweight-aware: converts display-added load to
  /// absolute load before calling calculateE1RM.
  double? _bb3ImpliedSetTargetE1rm(Wes2SetState set, double fallbackRir,
      Wes2ExerciseRow row, DateTime date, {E1rmFormula formula = E1rmFormula.goodlift}) {
    if (!_isBb3Locked(set.weight) || !_isBb3Locked(set.reps)) return null;
    double absWeight = set.weight.hintValue!;
    if (PeriodizationModelUtils.isBodyweightExercise(
        id: row.exerciseId, name: row.name, type: row.exerciseType)) {
      absWeight = PeriodizationModelUtils.toAbsoluteWeight(
        uid: uid,
        displayAddedKg: absWeight,
        exerciseId: row.exerciseId,
        exerciseName: row.name,
        exerciseType: row.exerciseType,
        asOfDate: date,
      );
    }
    final effectiveRir =
        _isBb3Locked(set.rir) ? set.rir.hintValue! : fallbackRir;
    final e = PeriodizationModelUtils.calculateE1RM(
      absWeight,
      set.reps.hintValue!.toDouble(),
      effectiveRir, formula: formula,
    );
    return e > 0 ? e : null;
  }

  /// Merges a model-derived [hint] into a double field.
  /// Explicit BB3 hint (non-null hintValue): unchanged.
  /// New hint: apply as modelHint. Stale modelHint with null recompute: clear.
  static Wes2FieldState<double> _mergeDouble(
      Wes2FieldState<double> field, double? hint) {
    if (_isBb3Locked(field)) return field;
    if (hint != null) return field.withHint(hint, FieldOrigin.modelHint);
    if (field.origin == FieldOrigin.modelHint) {
      return field.withHint(null, FieldOrigin.empty);
    }
    return field;
  }

  /// Merges a model-derived [hint] into an int field.
  static Wes2FieldState<int> _mergeInt(Wes2FieldState<int> field, int? hint) {
    if (_isBb3Locked(field)) return field;
    if (hint != null && hint > 0)
      return field.withHint(hint, FieldOrigin.modelHint);
    if (field.origin == FieldOrigin.modelHint) {
      return field.withHint(null, FieldOrigin.empty);
    }
    return field;
  }

  // ── Constraint helpers ─────────────────────────────────────────────────────
  // Priority: user actual > BB3 explicit hint (non-null hintValue) > null.
  // These are passed to BB3HintService so sibling fields are solved around the
  // same progression target E1RM with the constrained fields held fixed.

  static double? _constraintWeight(Wes2SetState s) =>
      s.weight.actualValue ??
      (s.weight.hintOrigin == FieldOrigin.bb3Hint ? s.weight.hintValue : null);

  static int? _constraintReps(Wes2SetState s) =>
      s.reps.actualValue ??
      (s.reps.hintOrigin == FieldOrigin.bb3Hint ? s.reps.hintValue : null);

  static double? _constraintRir(Wes2SetState s) =>
      s.rir.actualValue ??
      (s.rir.hintOrigin == FieldOrigin.bb3Hint ? s.rir.hintValue : null);

  // ── Phase 21F: RIR solver ─────────────────────────────────────────────────

  /// Searches RIR candidates [0.0, 0.5, …, 10.0] and returns the one whose
  /// calculateE1RM(weight, reps, candidate) is closest to [targetE1rm].
  /// Candidates are at 0.5 increments, so the result is already rounded to 0.5.
  /// Returns null when any input is invalid (≤ 0).
  static double? _solveRirForTargetE1rm({
    E1rmFormula formula = E1rmFormula.goodlift,
    required double targetE1rm,
    required double weight,
    required int reps,
  }) {
    if (targetE1rm <= 0 || weight <= 0 || reps <= 0) return null;
    double? bestRir;
    double bestDiff = double.infinity;
    for (int i = 0; i <= 20; i++) {
      final candidate = i * 0.5;
      final e1rm = PeriodizationModelUtils.calculateE1RM(
        weight,
        reps.toDouble(),
        candidate, formula: formula,
      );
      if (e1rm <= 0) continue;
      final diff = (e1rm - targetE1rm).abs();
      if (diff < bestDiff) {
        bestDiff = diff;
        bestRir = candidate;
      }
    }
    return bestRir;
  }

  // ── Drop-off helpers (Phase 21D) ──────────────────────────────────────────

  /// WES drop-off group for an exercise.
  /// Mirrors workout_entry_screen.dart _groupFor exactly:
  /// named overrides first (A, B), then category from exerciseSettings, else C.
  static String _dropGroup(
      String exerciseName, Map<String, dynamic>? exSettings) {
    final n = exerciseName.trim().toLowerCase();
    const groupA = {
      'chin-up',
      'bench press, barbell',
      'bench press, narrow grip',
      'bench press, larsen press',
      'bench press, long pause',
      'back squat, barbell',
      'back squat, low bar',
      'back squat, paused squat',
      'back squat, pin squat',
      'deadlift, conventional',
      'deadlift, deficit',
      'deadlift, sumo',
      'deadlift, sumo, deficit',
      'romanian deadlift',
    };
    if (groupA.contains(n)) return 'A';

    const groupB = {
      'overhead dumbbell press, unilateral',
      'overhead barbell press',
    };
    if (groupB.contains(n)) return 'B';

    final cat =
        (exSettings?['category'] as String?)?.toLowerCase().trim() ?? '';
    const groupC = {
      'horizontal press',
      'horizontal pull',
      'vertical press',
      'vertical pull',
      'squat pattern',
      'hip hinge',
    };
    const groupD = {
      'lateral raise',
      'arm extension',
      'arm curl',
      'leg extension',
      'leg curl',
      'hip abduction/adduction',
      'calf raise',
      'core',
    };
    if (groupC.contains(cat)) return 'C';
    if (groupD.contains(cat)) return 'D';
    return 'C';
  }

  /// Raw E1RM drop (kg) per set by group.  setIdx is 0-based (1 = Set 2, 2 = Set 3).
  static double _rawDropFor(String group, int setIdx) {
    switch (group) {
      case 'A':
        return 5.5;
      case 'B':
        if (setIdx == 1) return 1.5;
        if (setIdx == 2) return 4.3;
        return 1.5;
      case 'C':
        return 1.0;
      case 'D':
        return 0.3;
      default:
        return 1.0;
    }
  }

  /// Applies RIR gating: high-RIR previous set → reduced or zero drop.
  static double _gatedDrop(double drop, double prevRir) {
    if (prevRir > 2.0) return 0.0;
    if (prevRir >= 1.8 && prevRir <= 2.0) return drop * 0.8;
    return drop;
  }

  /// Returns the DUP Signature rep target for Set 1 using exerciseSettings
  /// min/max and the athlete's routed top-set history.
  ///
  /// History comes from [PeriodizationModelUtils.resolveTopSetHistory] — the
  /// single identity boundary (exerciseId first, legacy display name only for
  /// rows written without an id), sliced as-of [asOfDate] so editing an older
  /// day never sequences reps from workouts that happened afterwards. It is
  /// the same indexed snapshot every progression model reads, so DUP Signature
  /// can no longer disagree with them, and it costs an indexed lookup instead
  /// of a full rescan of every saved workout per row.
  ///
  /// Returns null when min/max are missing or invalid — never throws.
  int? _computeDupSignatureReps(
    Map<String, dynamic>? exSettings,
    int weekIndex,
    String exerciseId,
    String exerciseName,
    DateTime asOfDate,
  ) {
    final range = _parseDupSignatureRange(exSettings?['repTargets']);
    if (range == null) return null;
    final min = range['min']!;
    final max = range['max']!;

    double parseDouble(dynamic v) {
      if (v == null) return 0.0;
      if (v is num) return v.toDouble();
      return double.tryParse(v.toString().trim()) ?? 0.0;
    }

    // Routed history is newest-first, one top set per exercise/day.
    final routed = PeriodizationModelUtils.resolveTopSetHistory(
      exerciseId: exerciseId,
      exerciseName: exerciseName,
      asOfDate: asOfDate,
    );
    final rawHistory = <int>[
      for (final sample in routed)
        (parseDouble(sample['reps']) + parseDouble(sample['rir'])).floor(),
    ];

    // REsignatureRepTargets expects oldest-first; routed history is newest-first.
    final history = rawHistory.reversed.toList();
    final sequence = PeriodizationModelUtils.REsignatureRepTargets(
      min: min,
      max: max,
      history: history,
    );
    return sequence.isNotEmpty ? sequence.first : max;
  }

  /// Returns the set count from the rep target string for the given session.
  /// Uses weekN with week1 fallback (same as getRepTargetForSet).
  /// Returns 0 when the count cannot be parsed.
  static int _targetSetCountForSession({
    required Map<String, dynamic>? exSettings,
    required int weekIndex,
    required int sessionIndex,
  }) {
    if (exSettings == null) return 0;
    final repTargets = exSettings['repTargets'];
    if (repTargets is! Map) return 0;
    final model = (exSettings['periodizationModel'] as String?) ?? '';
    final isDupWeekOrExposure =
        model == 'DUP, By Week' || model == 'DUP, By Exposure';
    final weekKey = 'week${weekIndex + 1}';
    final weekData = isDupWeekOrExposure
        ? repTargets['week1']
        : (repTargets.containsKey(weekKey)
            ? repTargets[weekKey]
            : repTargets['week1']);
    if (weekData is! Map) return 0;
    final instanceKey = 'instance${sessionIndex + 1}';
    final raw =
        (weekData[instanceKey] ?? weekData['instance1'])?.toString() ?? '';
    final match = RegExp(r'[xX]\s*(\d+)').firstMatch(raw.trim());
    if (match == null) return 0;
    final planCount = int.tryParse(match.group(1)!) ?? 0;
    return planCount;
  }

  /// Returns the effective set count for hint row generation.
  /// Never shrinks below row.setCount — blank added sets are intentional state.
  ///
  /// A row whose structure is ESTABLISHED (loaded from a saved workout row, or
  /// carrying local structural intent) is never grown back to the planned
  /// count: doing so resurrected a set the athlete had deleted on the next
  /// hint pass. Plan-only rows still take their initial count from the plan.
  static int _resolveEffectiveSetCount(Wes2ExerciseRow row, int planCount) {
    final current = row.setCount > 0 ? row.setCount : 3;
    if (row.structureEstablished) return current;
    if (planCount > current) return planCount;
    return current;
  }

  /// Parses a DUP Signature min/max rep range from a raw repTargets value.
  /// DUP Signature range is block-scoped; no week index needed.
  /// Priority: repRange.{min,max} → week1.{min,max} → week1.instance1 string.
  /// Uses only safe conversions — never throws on malformed data.
  static Map<String, int>? _parseDupSignatureRange(dynamic repTargetsRaw) {
    Map<String, dynamic>? asStringMap(dynamic v) {
      if (v is Map) return Map<String, dynamic>.from(v);
      return null;
    }

    int? parseInt(dynamic v) {
      if (v == null) return null;
      if (v is num) return v.toInt();
      return int.tryParse(v.toString().trim());
    }

    Map<String, int>? fromMap(Map<String, dynamic>? m) {
      if (m == null) return null;
      final mn = parseInt(m['min']);
      final mx = parseInt(m['max']);
      if (mn != null && mx != null && mn < mx) return {'min': mn, 'max': mx};
      return null;
    }

    final repTargets = asStringMap(repTargetsRaw);
    if (repTargets == null) return null;

    // 1. repRange — canonical block-scoped shape
    final r1 = fromMap(asStringMap(repTargets['repRange']));
    if (r1 != null) return r1;

    // 2. week1.{min,max} — compatibility fallback
    final week1 = asStringMap(repTargets['week1']);
    final r2 = fromMap(week1);
    if (r2 != null) return r2;

    // 3. week1.instance1 string e.g. "6 – 12 reps" / "6-12" / "6 - 12"
    if (week1 != null) {
      final raw = week1['instance1']?.toString();
      if (raw != null) {
        final m = RegExp(r'(\d+)\s*[–\-—]\s*(\d+)').firstMatch(raw);
        if (m != null) {
          final mn = int.tryParse(m.group(1)!);
          final mx = int.tryParse(m.group(2)!);
          if (mn != null && mx != null && mn < mx)
            return {'min': mn, 'max': mx};
        }
      }
    }

    return null;
  }
}

/// One row's hint computation for one pass.
///
/// Holds the context that does not change between sets (week/session indices,
/// plan count, settings, timed and bodyweight flags) and answers the
/// resolver's per-set questions. Building it once per pass keeps DUP
/// resolution and the plan lookups off the per-set path, which matters because
/// the accepted-hint view may ask for several variants of the same set.
class Wes2RowHintContext implements Wes2SetHintComputer {
  Wes2RowHintContext({
    required this.service,
    required this.row,
    required this.uid,
    required this.date,
    required this.weekIndex,
    required this.sessionIndex,
    required this.rirSessionIndex,
    this.exposurePosition,
    required this.planCount,
    required this.exSettings,
    required this.effectiveCount,
    required this.isTimed,
    required this.isWeightedTimed,
  });

  E1rmFormula get formula => PeriodizationModelUtils.formulaFor(row.exerciseId, row.name, uid: uid);

  final Wes2HintServiceImpl service;
  final Wes2ExerciseRow row;
  final String uid;
  final DateTime date;
  final int weekIndex;
  /// Rep-target instance index (the weekday position for non-exposure models).
  final int sessionIndex;

  /// RIR session index — resolved separately from the rep instance.
  final int rirSessionIndex;

  /// Canonical exposure position (exposure models only).
  final int? exposurePosition;
  final int planCount;
  final Map<String, dynamic>? exSettings;
  final int effectiveCount;
  final bool isTimed;
  final bool isWeightedTimed;

  bool _pureSet1Computed = false;
  double? _pureSet1E1rm;
  bool _computingPureSet1 = false;

  /// The authoritative input for this pass (actuals + current prescriptions).
  Wes2ExerciseRow? _boundInput;

  /// Binds the built input. Everything that needs the prescription context —
  /// the pure Set 1 fallback in particular — reads it from here.
  void bindInput(Wes2ExerciseRow input) => _boundInput = input;

  /// Timed rows: BB3 rep prescriptions are in rep units and must become
  /// seconds once, from the prescription itself — never from an already
  /// converted hint, which is how a value could be multiplied twice.
  Wes2ExerciseRow preprocessTimed(Wes2ExerciseRow input) {
    if (!isTimed) return input;
    return input.copyWith(
      sets: input.sets.map((Wes2SetState s) {
        Wes2SetState u = s;
        if (Wes2HintServiceImpl._isBb3Locked(s.reps) && s.reps.hintValue != null) {
          u = u.copyWith(
              reps: u.reps.withHint(s.reps.hintValue! * 5, FieldOrigin.modelHint));
        }
        if (Wes2HintServiceImpl._isBb3Locked(s.rir)) {
          u = u.copyWith(rir: u.rir.withHint(null, FieldOrigin.empty));
        }
        if (!isWeightedTimed && Wes2HintServiceImpl._isBb3Locked(s.weight)) {
          u = u.copyWith(weight: u.weight.withHint(null, FieldOrigin.empty));
        }
        return u;
      }).toList(),
    );
  }

  @override
  Wes2SetState computeSet({
    required int setIdx,
    required Wes2SetState input,
    required Wes2SetState? prevResolved,
  }) {
    if (setIdx == 0 || prevResolved == null) {
      return service._computeSet1Hints(
        row: row,
        set: input,
        weekIndex: weekIndex,
        sessionIndex: sessionIndex,
        date: date,
        uid: uid,
        pureSet1E1rm: _pureSet1,
        rirSessionIndex: rirSessionIndex,
        exposurePosition: exposurePosition, formula: formula,
      );
    }
    return service._computeSetNHints(
      row: row,
      set: input,
      prevSet: prevResolved,
      setIdx: setIdx,
      planCount: planCount,
      exSettings: exSettings,
      weekIndex: weekIndex,
      // Set N reads only the RIR plan from this index.
      sessionIndex: rirSessionIndex,
      date: date, formula: formula,
    );
  }

  /// The E1RM of this day's Set 1 with NO entries — computed once per pass.
  double? _pureSet1() {
    if (_pureSet1Computed) return _pureSet1E1rm;
    if (_computingPureSet1) return null; // never re-enter
    _computingPureSet1 = true;
    try {
      final List<Wes2SetState> inputSets =
          _boundInput?.sets ?? const <Wes2SetState>[];
      final Wes2SetState source = inputSets.isNotEmpty
          ? inputSets.first
          : const Wes2SetState(setIndex: 0);
      final Wes2SetState bare = Wes2SetState(
        setIndex: 0,
        weight: _hintOnly<double>(source.weight),
        reps: _hintOnly<int>(source.reps),
        rir: _hintOnly<double>(source.rir),
      );
      final Wes2SetState pure = service._computeSet1Hints(
        row: row,
        set: bare,
        weekIndex: weekIndex,
        sessionIndex: sessionIndex,
        date: date,
        uid: uid,
        rirSessionIndex: rirSessionIndex,
        exposurePosition: exposurePosition, formula: formula,
      );
      final double? w = pure.weight.hintValue;
      final int? r = pure.reps.hintValue;
      if (w != null && r != null) {
        final double absW = PeriodizationModelUtils.isBodyweightExercise(
                id: row.exerciseId, name: row.name, type: row.exerciseType)
            ? PeriodizationModelUtils.toAbsoluteWeight(
                uid: uid,
                displayAddedKg: w,
                exerciseId: row.exerciseId,
                exerciseName: row.name,
                exerciseType: row.exerciseType,
                asOfDate: date,
              )
            : w;
        final double e = PeriodizationModelUtils.calculateE1RM(
            absW, r.toDouble(), pure.rir.hintValue ?? 0.0, formula: formula);
        if (e > 0) _pureSet1E1rm = e;
      }
    } catch (_) {
      _pureSet1E1rm = null;
    } finally {
      _computingPureSet1 = false;
      _pureSet1Computed = true;
    }
    return _pureSet1E1rm;
  }

  /// Keeps only the prescription side of a field (used to build the pure
  /// Set 1 context: the plan still applies, the athlete's entries do not).
  static Wes2FieldState<T> _hintOnly<T extends Object>(Wes2FieldState<T> f) {
    final bool prescribed =
        f.hintOrigin == FieldOrigin.bb3Hint && f.hintValue != null;
    return Wes2FieldState<T>(
      hintValue: prescribed ? f.hintValue : null,
      hintOrigin: prescribed ? FieldOrigin.bb3Hint : FieldOrigin.empty,
      origin: prescribed ? FieldOrigin.bb3Hint : FieldOrigin.empty,
    );
  }
}
