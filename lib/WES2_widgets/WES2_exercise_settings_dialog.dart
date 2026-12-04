import '../e1rm.dart';
import '../exercise_formula_field.dart';
import '../exercise_formula_preferences.dart';
import '../units/exercise_unit_registry.dart';
import '../units/weight_unit.dart';
import 'package:flutter/material.dart';
import '../WES2_plan_service.dart';
import '../active_instance.dart';
import '../block_exercise_defaults_repository.dart';
import '../exercise_catalog.dart';
import '../exercise_model_registry.dart';
import '../settings_merge.dart';
import '../wes2_exercise_settings_patch.dart';


class Wes2ExerciseSettingsDialog extends StatefulWidget {
  final String uid;
  final String blockId;
  final String exerciseId;
  final String exerciseName;
  final int weekIndex; // 0-based
  final int dayIndex; // 0-based, used as estimated session display
  final int totalBlockWeeks; // used to write RIR from current week forward
  final Wes2PlanService planService;
  final int?
      resolvedActiveInstanceOverride; // history-aware override for DUP models
  final int?
      completedInstanceCount; // completed instances of this exercise in the active block to date
  final int?
      weeklyInstanceOverride; // BB3-computed within-week instance number (1-based)
  /// 1-based RIR session the hint engine uses for the selected workout, derived
  /// from the block-relative dayIndex (days % 7) + 1 — independent of the
  /// rep-target instance. Null when the caller cannot supply the correct source.
  final int? activeRirSessionIndex;
  /// The canonical active instance (ActiveInstanceResolver) the BB3 hint uses
  /// for this exercise and date. When supplied it is the source of the
  /// displayed rep-target instance, so the dialog shows the instance the hint
  /// uses. The highlighted RIR session follows [activeRirSessionIndex] when
  /// given (the effective WES2 RIR selection); otherwise this instance's.
  final ActiveInstance? activeInstance;

  const Wes2ExerciseSettingsDialog({
    super.key,
    required this.uid,
    required this.blockId,
    required this.exerciseId,
    required this.exerciseName,
    required this.weekIndex,
    required this.dayIndex,
    required this.totalBlockWeeks,
    required this.planService,
    this.resolvedActiveInstanceOverride,
    this.completedInstanceCount,
    this.weeklyInstanceOverride,
    this.activeRirSessionIndex,
    this.activeInstance,
  });

  @override
  State<Wes2ExerciseSettingsDialog> createState() =>
      _Wes2ExerciseSettingsDialogState();
}

class _Wes2ExerciseSettingsDialogState
    extends State<Wes2ExerciseSettingsDialog> {
  bool _loading = true;
  String? _loadError;
  bool _saving = false;
  String? _saveError;
  String? _exerciseType;
  bool _showVelocityField = false;

  // The full exerciseSettings map from the block doc (for merging on save).
  Map<String, dynamic> _existingSettings = {};

  // The exercise's display unit and the unit it had when the dialog opened.
  // Increments are canonical kilograms; the fields show and accept this unit.
  ExerciseWeightUnit _weightUnit = ExerciseWeightUnit.kg;
  ExerciseWeightUnit _initialWeightUnit = ExerciseWeightUnit.kg;
  // Canonical kg increments as loaded — an increment field whose text still
  // shows exactly this value (in the current unit) is unchanged, so an
  // untouched value is never rewritten and can never drift.
  double? _incPrimaryKg;
  double? _incSecondaryKg;

  E1rmFormula? _formulaEdit;

  // The block changes this dialog has already saved, when only the formula is
  // still to be saved. A retry does not write them again, and closing the
  // dialog still reports that something was saved.
  String? _savedPatch;

  // Dropdown state
  String? _periodizationModel;
  String? _rirModel;
  String? _progressionModel;

  // Text controllers
  final _weeklyFrequencyCtrl = TextEditingController();
  final _incrementsPrimaryCtrl = TextEditingController();
  final _incrementsSecondaryCtrl = TextEditingController();
  final _defaultSetsCtrl = TextEditingController();

  // repTargets for current week: instanceN → format string, or 'min'/'max' for Signature
  final Map<String, TextEditingController> _repTargetCtrls = {};

  // rirPlan for current week: sessionN_setM → rir string
  final Map<String, TextEditingController> _rirPlanCtrls = {};

  // Snapshots of values as loaded from Firestore (after repair); used at save
  // time to build a dirty-field patch — only changed leaves are submitted.
  final Map<String, String> _originalRirPlanValues = {};
  final Map<String, String> _originalRepTargetValues = {};
  bool _initialShowVelocity = false;

  // True only when the loaded configuration is complete and usable. When false
  // the dialog fails closed: Save is disabled so a sparse object can't be saved.
  bool _settingsUsable = false;

  // Defaults shown in memory for an exercise that genuinely has no usable
  // stored settings. Stored only when the user presses Save.
  bool _pendingDefaults = false;

  @override
  void initState() {
    super.initState();
    _loadSettings();
  }

  @override
  void dispose() {
    _weeklyFrequencyCtrl.dispose();
    _incrementsPrimaryCtrl.dispose();
    _incrementsSecondaryCtrl.dispose();
    _defaultSetsCtrl.dispose();
    for (final c in _repTargetCtrls.values) {
      c.dispose();
    }
    for (final c in _rirPlanCtrls.values) {
      c.dispose();
    }
    super.dispose();
  }

  String get _weekKey => 'week${widget.weekIndex + 1}';

  bool get _isDupSignature => _periodizationModel == 'DUP, Signature';

  bool get _isDupWeekOrExposure =>
      _periodizationModel == 'DUP, By Week' ||
      _periodizationModel == 'DUP, By Exposure';

  int get _weeklyInstanceDisplay {
    if (widget.weeklyInstanceOverride != null)
      return widget.weeklyInstanceOverride!;
    final count = _sessionCount;
    if (count <= 0) return 1;
    return (widget.dayIndex % count) + 1;
  }

  int get _globalInstanceDisplay {
    if (widget.completedInstanceCount != null)
      return widget.completedInstanceCount!;
    final count = _sessionCount;
    if (count <= 0) return widget.dayIndex + 1;
    return (widget.weekIndex * count) + _weeklyInstanceDisplay;
  }

  /// weekData source for rep-target slot count and active instance resolution.
  /// DUP By Week / DUP By Exposure: always week1 (single repeating template;
  /// never let polluted weekN keys affect slot count or active instance).
  /// Other models: current week with week1 fallback.
  Map<String, dynamic>? get _repTargetWeekData {
    final repTargets = _existingSettings['repTargets'] as Map<String, dynamic>?;
    if (repTargets == null) return null;
    if (_isDupWeekOrExposure) {
      return repTargets['week1'] as Map<String, dynamic>?;
    }
    return (repTargets.containsKey(_weekKey)
        ? repTargets[_weekKey]
        : repTargets['week1']) as Map<String, dynamic>?;
  }

  int get _microcycleSlotCount {
    final weekData = _repTargetWeekData;
    if (weekData == null) return 0;
    return weekData.keys.where((k) => k.startsWith('instance')).length;
  }

  /// 1-based rep target instance number WES2 is using for today.
  /// Mirrors _targetSetCountForSession / getRepTargetForSet instance selection:
  /// if instance${dayIndex+1} exists in weekData → use it; else fall back to 1.
  int get _resolvedActiveInstanceNumber {
    final ActiveInstance? active = widget.activeInstance;
    if (active != null) return active.repInstanceIndex + 1;
    if (_isDupSignature) return 1;
    final weekData = _repTargetWeekData;
    if (weekData == null) return 1;
    // Use history-aware override when provided (DUP By Exposure / By Week).
    // Clamp to valid slot range so a stale override cannot point outside the microcycle.
    final slotCount = _microcycleSlotCount;
    if (widget.resolvedActiveInstanceOverride != null && slotCount > 0) {
      final clamped =
          ((widget.resolvedActiveInstanceOverride! - 1) % slotCount) + 1;
      return clamped;
    }
    final candidate = widget.dayIndex + 1;
    final resolved = weekData.containsKey('instance$candidate') ? candidate : 1;
    return resolved;
  }

  String get _microcycleInstanceDisplay {
    final n = _microcycleSlotCount;
    if (n <= 0) return 'Not set';
    return '$_resolvedActiveInstanceNumber of $n';
  }

  int get _sessionCount {
    final wf = int.tryParse(_weeklyFrequencyCtrl.text.trim());
    if (wf != null && wf > 0) return wf;
    final existing = _existingSettings['weeklyFrequency'];
    if (existing is num && existing.toInt() > 0) return existing.toInt();
    return 3;
  }

  /// Returns the planned set count for [sessionNumber] (1-based).
  /// DUP Signature: uses live _defaultSetsCtrl.text, then saved defaultSets, then 3.
  /// Other models: parses "N x M" from instanceN rep target, then saved defaultSets, then 3.
  int _setCountForSession(int sessionNumber) {
    if (!_isDupSignature) {
      final raw = _repTargetCtrls['instance$sessionNumber']?.text.trim() ?? '';
      if (raw.isNotEmpty) {
        final m = RegExp(r'[xX]\s*(\d+)').firstMatch(raw);
        if (m != null) {
          final n = int.tryParse(m.group(1)!);
          if (n != null && n > 0) return n.clamp(1, 10);
        }
      }
    }
    if (_isDupSignature) {
      final live = int.tryParse(_defaultSetsCtrl.text.trim());
      if (live != null && live > 0) return live.clamp(1, 10);
    }
    final ds = (_existingSettings['defaultSets'] as num?)?.toInt();
    if (ds != null && ds > 0) return ds.clamp(1, 10);
    return 3;
  }

  Future<void> _loadSettings() async {
    try {
      final allSettings = await widget.planService.loadExerciseSettings(
        uid: widget.uid,
        blockId: widget.blockId,
      );
      if (!mounted) return;

      final raw = allSettings[widget.exerciseId];
      Map<String, dynamic>? loaded = raw is Map<String, dynamic> ? raw : null;
      _pendingDefaults = false;
      // Absent OR incomplete (e.g. only week-N fragments): decide from the
      // server copy (read-only) whether the load itself was incomplete.
      if (!BlockExerciseDefaultsRepository.isSettingsUsable(loaded)) {
        final stored = await widget.planService.repairExerciseShadows(
          uid: widget.uid,
          blockId: widget.blockId,
          exerciseId: widget.exerciseId,
        );
        if (!mounted) return;
        if (BlockExerciseDefaultsRepository.isSettingsUsable(stored)) {
          // The server has usable settings the load did not return: fail
          // closed rather than present (and later save) a partial object.
          setState(() {
            _loading = false;
            _loadError = 'Settings could not be loaded completely. '
                'Close and try again.';
          });
          return;
        }
        final projected =
            await BlockExerciseDefaultsRepository.projectExerciseDefaults(
          uid: widget.uid,
          exerciseId: widget.exerciseId,
          existing: loaded,
        );
        if (BlockExerciseDefaultsRepository.isSettingsUsable(projected)) {
          loaded = projected;
          _pendingDefaults = true;
        }
      }
      Map<String, dynamic> settings = loaded ?? {};

      // Repair recoverable sparse weekN shadows BEFORE controllers populate, so
      // a valid exercise never opens with unexplained blank reps/RIR fields.
      // Conservative + evidence-based: only removes proven sparse shadows or
      // fills genuinely missing leaves — never overwrites present custom values.
      // In memory only: opening or cancelling the cog never writes; Save
      // persists the repair (saveExerciseSettings applies the same transform
      // to this exercise's server copy).
      if (settings.isNotEmpty) {
        settings = SettingsMerge.repairShadows(settings).$1;
      }
      if (!mounted) return;

      _existingSettings = settings;
      _settingsUsable =
          BlockExerciseDefaultsRepository.isSettingsUsable(settings);

      _periodizationModel = settings['periodizationModel'] as String?;
      _rirModel = settings['rirModel'] as String?;
      _progressionModel = settings['progressionModel'] as String?;

      final explicitVelocity = settings['showVelocityField'];
      _showVelocityField = explicitVelocity is bool
          ? explicitVelocity
          : ExerciseModelRegistry.defaultVelocityExerciseIds
              .contains(widget.exerciseId);
      _initialShowVelocity = _showVelocityField;

      final wf = settings['weeklyFrequency'];
      _weeklyFrequencyCtrl.text = wf != null ? '$wf' : '';

      _weightUnit = ExerciseUnitRegistry.shared.unitsFor(widget.uid,
          blockSettings: <String, dynamic>{widget.exerciseId: settings}).unitFor(
          widget.exerciseId);
      _initialWeightUnit = _weightUnit;
      final increments = settings['increments'] as Map<String, dynamic>?;
      _incPrimaryKg = (increments?['primary'] as num?)?.toDouble();
      _incSecondaryKg = (increments?['secondary'] as num?)?.toDouble();
      _incrementsPrimaryCtrl.text = _incrementText(
          _incPrimaryKg, increments?['primary']);
      _incrementsSecondaryCtrl.text = _incrementText(
          _incSecondaryKg, increments?['secondary']);

      _defaultSetsCtrl.text = settings['defaultSets']?.toString() ?? '';

      _populateRepTargets(settings);
      _populateRirPlan(settings);

      // Fetch exercise type for display in footer. Resolve global first, then
      // this account's custom pool so custom exercises show their type too.
      try {
        final ex = await ExerciseCatalog.resolveExercise(
          exerciseId: widget.exerciseId,
          uid: widget.uid,
        );
        if (mounted) {
          _exerciseType = ex?.type;
        }
      } catch (_) {
        // Non-critical; footer shows 'Not set' if unavailable.
      }

      setState(() => _loading = false);
    } catch (e) {
      if (!mounted) return;
      setState(() {
        _loading = false;
        _loadError = 'Failed to load settings.';
      });
    }
  }

  void _populateRepTargets(Map<String, dynamic> settings) {
    for (final c in _repTargetCtrls.values) {
      c.dispose();
    }
    _repTargetCtrls.clear();
    _originalRepTargetValues.clear();

    if (_isDupSignature) {
      final range = _parseDupSignatureRange(settings['repTargets']);
      final minText = range?['min']?.toString() ?? '';
      final maxText = range?['max']?.toString() ?? '';
      _repTargetCtrls['min'] = TextEditingController(text: minText);
      _repTargetCtrls['max'] = TextEditingController(text: maxText);
      _originalRepTargetValues['min'] = minText;
      _originalRepTargetValues['max'] = maxText;
    } else {
      final repTargets = settings['repTargets'] as Map<String, dynamic>?;
      // DUP By Week/Exposure: week1 is the single repeating microcycle template.
      // Other models: prefer current week, fall back to week1.
      Map<String, dynamic>? weekData;
      if (_isDupWeekOrExposure) {
        weekData = repTargets?['week1'] as Map<String, dynamic>?;
      } else {
        weekData = (repTargets?[_weekKey] ?? repTargets?['week1'])
            as Map<String, dynamic>?;
      }
      final count = _sessionCount;
      for (int i = 1; i <= count; i++) {
        final key = 'instance$i';
        final text = weekData?[key]?.toString() ?? '';
        _repTargetCtrls[key] = TextEditingController(text: text);
        _originalRepTargetValues[key] = text;
      }
    }
  }

  void _populateRirPlan(Map<String, dynamic> settings) {
    for (final c in _rirPlanCtrls.values) {
      c.dispose();
    }
    _rirPlanCtrls.clear();
    _originalRirPlanValues.clear();

    final rirPlan = settings['rirPlan'] as Map<String, dynamic>?;
    final weekData =
        (rirPlan?[_weekKey] ?? rirPlan?['week1']) as Map<String, dynamic>?;

    final count = _sessionCount;
    for (int i = 1; i <= count; i++) {
      final sessionKey = 'session$i';
      final sessionData = weekData?[sessionKey] as Map<String, dynamic>?;
      final sc = _setCountForSession(i);
      for (int s = 1; s <= sc; s++) {
        final key = '${sessionKey}_set$s';
        final setData = sessionData?['set$s'] as Map<String, dynamic>?;
        final loaded = setData?['rir']?.toString() ?? '';
        _rirPlanCtrls[key] = TextEditingController(text: loaded);
        _originalRirPlanValues[key] = loaded;
      }
    }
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

  /// A stored increment as the field shows it in the current unit. A
  /// non-numeric legacy value is shown as stored.
  String _incrementText(double? kg, Object? raw) {
    // Kilograms read exactly as they always did.
    if (kg != null && _weightUnit != ExerciseWeightUnit.kg) {
      return formatWeightNumber(_weightUnit.fromKg(kg));
    }
    return raw?.toString() ?? '';
  }

  /// "Primary Increment" in kg (unchanged); "Primary Increment (lb)" in lb.
  String _unitLabel(String label) =>
      _weightUnit == ExerciseWeightUnit.kg ? label : '$label (lb)';

  /// The increment a field now holds, as a patch value: unchanged (null
  /// result, [changed] false) when the text still shows the loaded value;
  /// otherwise canonical kg (or the raw text / null for a clear).
  (bool changed, Object? value) _incrementPatch(
      String text, double? baseKg, Object? baseRaw) {
    final String t = text.trim();
    if (t == _incrementText(baseKg, baseRaw)) return (false, null);
    if (t.isEmpty) return (baseRaw != null, null);
    final double? kg = parseDisplayToKg(t, _weightUnit);
    return (true, kg ?? t);
  }

  /// Switching kg ⇄ lb re-expresses what the increment fields show; the
  /// canonical values underneath do not change.
  void _onWeightUnitChanged(ExerciseWeightUnit next) {
    if (next == _weightUnit) return;
    String reexpress(String text, double? baseKg, Object? baseRaw) {
      final String t = text.trim();
      if (t == _incrementText(baseKg, baseRaw)) {
        // Untouched: show the stored value in the new unit (kg as stored).
        if (baseKg == null) return t;
        return next == ExerciseWeightUnit.kg
            ? (baseRaw?.toString() ?? t)
            : formatWeightNumber(next.fromKg(baseKg));
      }
      final double? kg = parseDisplayToKg(t, _weightUnit);
      return kg == null ? t : formatWeightNumber(next.fromKg(kg));
    }

    final Map<String, dynamic> inc =
        (_existingSettings['increments'] as Map<String, dynamic>?) ?? const {};
    final String p =
        reexpress(_incrementsPrimaryCtrl.text, _incPrimaryKg, inc['primary']);
    final String q = reexpress(
        _incrementsSecondaryCtrl.text, _incSecondaryKg, inc['secondary']);
    setState(() {
      _weightUnit = next;
      _incrementsPrimaryCtrl.text = p;
      _incrementsSecondaryCtrl.text = q;
    });
  }

  /// Builds an explicit dirty-field patch by diffing the live controllers
  /// against the snapshot captured at load (after repair). Only leaves the user
  /// actually changed are included — the dialog never submits a reconstructed
  /// full rirPlan / repTargets / settings object.
  ExerciseSettingsPatch _buildPatch() {
    final scalarChanges = <String, dynamic>{};
    final incrementChanges = <String, dynamic>{};
    final repTargetChanges = <RepTargetChange>[];
    final rirChanges = <RirChange>[];

    // ── Scalars ──────────────────────────────────────────────────────────────
    if (_periodizationModel != null &&
        _periodizationModel != _existingSettings['periodizationModel']) {
      scalarChanges['periodizationModel'] = _periodizationModel;
    }
    if (_rirModel != null && _rirModel != _existingSettings['rirModel']) {
      scalarChanges['rirModel'] = _rirModel;
    }
    if (_progressionModel != null &&
        _progressionModel != _existingSettings['progressionModel']) {
      scalarChanges['progressionModel'] = _progressionModel;
    }

    final wf = int.tryParse(_weeklyFrequencyCtrl.text.trim());
    final existingWf = (_existingSettings['weeklyFrequency'] as num?)?.toInt();
    if (wf != null && wf != existingWf) {
      scalarChanges['weeklyFrequency'] = wf;
    }

    if (_isDupSignature) {
      final ds = int.tryParse(_defaultSetsCtrl.text.trim());
      final existingDs = (_existingSettings['defaultSets'] as num?)?.toInt();
      if (ds != null && ds != existingDs) {
        scalarChanges['defaultSets'] = ds;
      }
    }

    if (_showVelocityField != _initialShowVelocity) {
      scalarChanges['showVelocityField'] = _showVelocityField;
    }

    // ── Weight unit (display only; no stored number is touched) ────────────────
    if (_weightUnit != _initialWeightUnit) {
      scalarChanges[kWeightUnitField] = _weightUnit.storageValue;
    }

    // ── Increments (merge only changed sub-keys; entered in the exercise's
    // unit, stored as canonical kg) ────────────────────────────────────────
    final existingInc =
        (_existingSettings['increments'] as Map<String, dynamic>?) ?? const {};
    final (primChanged, primValue) = _incrementPatch(
        _incrementsPrimaryCtrl.text, _incPrimaryKg, existingInc['primary']);
    if (primChanged) incrementChanges['primary'] = primValue;
    final (secChanged, secValue) = _incrementPatch(
        _incrementsSecondaryCtrl.text, _incSecondaryKg, existingInc['secondary']);
    if (secChanged) incrementChanges['secondary'] = secValue;

    // ── Rep targets ────────────────────────────────────────────────────────────
    for (final entry in _repTargetCtrls.entries) {
      final current = entry.value.text.trim();
      final original = _originalRepTargetValues[entry.key] ?? '';
      if (current == original) continue;
      repTargetChanges.add(
          RepTargetChange(entry.key, current.isEmpty ? null : current));
    }

    // ── RIR ────────────────────────────────────────────────────────────────────
    for (final entry in _rirPlanCtrls.entries) {
      final current = entry.value.text.trim();
      final original = _originalRirPlanValues[entry.key] ?? '';
      if (current == original) continue;
      final parts = entry.key.split('_'); // ['sessionN', 'setM']
      if (parts.length != 2) continue;
      rirChanges.add(RirChange(
        session: parts[0],
        set: parts[1],
        rir: current.isEmpty ? null : current,
      ));
    }

    return ExerciseSettingsPatch(
      scalarChanges: scalarChanges,
      incrementChanges: incrementChanges,
      repTargetChanges: repTargetChanges,
      rirChanges: rirChanges,
      totalBlockWeeks: widget.totalBlockWeeks,
    );
  }

  /// [patch]'s changes as text, to tell whether they have been saved already.
  static String _patchText(ExerciseSettingsPatch patch) => <Object>[
        patch.scalarChanges,
        patch.clearedScalars,
        patch.incrementChanges,
        for (final RepTargetChange c in patch.repTargetChanges)
          '${c.key}=${c.value}',
        for (final RirChange c in patch.rirChanges)
          '${c.session}.${c.set}=${c.rir}',
      ].join('|');

  /// Saves what was changed.
  ///
  /// The formula belongs to the athlete, not the block, and can be saved
  /// offline. Block settings need a connection. So:
  ///   * If only the formula changed, the block is not touched at all.
  ///   * Otherwise the block is saved first. If that fails, the formula is
  ///     left alone, so Cancel still means it did not change. If only the
  ///     formula then fails, the message says the rest is saved, and a retry
  ///     saves just the formula.
  Future<void> _save() async {
    final E1rmFormula? formula = _formulaEdit;
    final ExerciseSettingsPatch patch = _buildPatch();
    final bool formulaOnly = formula != null && patch.isEmpty;

    // Fail closed: never persist when the loaded object is not a complete,
    // usable configuration. The formula is not part of it.
    if (!_settingsUsable && !formulaOnly) {
      setState(() {
        _saveError =
            'Settings are incomplete and could not be repaired safely. '
            'Please reopen this exercise.';
      });
      return;
    }
    if (_isDupSignature && !formulaOnly) {
      final int? ds = int.tryParse(_defaultSetsCtrl.text.trim());
      if (ds != null && ds < 1) {
        setState(() => _saveError = 'Default Set Count must be at least 1.');
        return;
      }
    }

    setState(() {
      _saving = true;
      _saveError = null;
    });

    final String patchText = _patchText(patch);
    if (!formulaOnly && patchText != _savedPatch) {
      try {
        await _saveBlockSettings(patch);
      } catch (e) {
        _failed(formula == null
            ? 'Could not save — check your connection and try again.'
            : 'Could not save the block settings, so the E1RM formula was not '
                'changed either. Block settings need a connection. To save only '
                'the formula offline, cancel and change just the formula.');
        return;
      }
      _savedPatch = patchText;
    }

    FormulaSave? result;
    if (formula != null) {
      try {
        result = await ExerciseFormulaPreferences.shared.save(
            widget.uid, widget.exerciseId, formula,
            exerciseName: widget.exerciseName);
      } catch (e) {
        final String saved =
            _savedPatch == null ? '' : 'Your other changes are saved. ';
        _failed('${saved}The E1RM formula was not saved. '
            '${ExerciseFormulaPreferences.isPermissionDenied(e) ? 'You may no longer have access to change it.' : 'Please try again.'}');
        return;
      }
    }

    if (!mounted) return;
    final ScaffoldMessengerState? messenger =
        ScaffoldMessenger.maybeOf(context);
    Navigator.of(context).pop(true);
    if (result == FormulaSave.queued) {
      messenger?.showSnackBar(SnackBar(
          content: Text('E1RM formula: ${kFormulaQueuedNote.toLowerCase()}')));
    }
  }

  Future<void> _saveBlockSettings(ExerciseSettingsPatch patch) async {
    // Explicit Save: store defaults for an exercise that had none, then
    // persist this exercise's heal/repair plus the user's changed leaves
    // (saveExerciseSettings writes nothing when the result is unchanged).
    if (_pendingDefaults) {
      await BlockExerciseDefaultsRepository.ensureExerciseDefaults(
        uid: widget.uid,
        blockId: widget.blockId,
        exerciseId: widget.exerciseId,
      );
    }
    await widget.planService.saveExerciseSettings(
      uid: widget.uid,
      blockId: widget.blockId,
      exerciseId: widget.exerciseId,
      patch: patch,
    );
    if (patch.scalarChanges.containsKey(kWeightUnitField)) {
      // Every screen shows the new unit at once (and offline); the server
      // publishes it for friends in the background.
      ExerciseUnitRegistry.shared
          .noteLocalChoice(widget.uid, widget.exerciseId, _weightUnit);
    }
  }

  void _failed(String message) {
    if (!mounted) return;
    setState(() {
      _saving = false;
      _saveError = message;
    });
  }

  /// Closes without saving. If the block changes were already saved, says so,
  /// so the caller reloads them.
  void _close() => Navigator.of(context).pop(_savedPatch == null ? null : true);

  @override
  Widget build(BuildContext context) {
    // Tapping outside, or Back, closes it the same way as Cancel.
    return PopScope<Object?>(
      canPop: _savedPatch == null,
      onPopInvokedWithResult: (bool didPop, _) {
        if (!didPop && !_saving) _close();
      },
      child: _buildDialog(context),
    );
  }

  Widget _buildDialog(BuildContext context) {
    return AlertDialog(
      insetPadding: const EdgeInsets.symmetric(horizontal: 8, vertical: 12),
      titlePadding: const EdgeInsets.fromLTRB(14, 14, 14, 0),
      contentPadding: const EdgeInsets.fromLTRB(14, 10, 14, 0),
      actionsPadding: const EdgeInsets.fromLTRB(14, 4, 14, 10),
      title: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        mainAxisSize: MainAxisSize.min,
        children: [
          Text(
            widget.exerciseName,
            maxLines: 2,
            overflow: TextOverflow.ellipsis,
            style: const TextStyle(fontSize: 16, fontWeight: FontWeight.w600),
          ),
          const SizedBox(height: 2),
          Text(
            'Week ${widget.weekIndex + 1} · Session $_weeklyInstanceDisplay of $_sessionCount',
            style: const TextStyle(fontSize: 12, color: Colors.white54),
          ),
        ],
      ),
      content: SizedBox(
        width: MediaQuery.of(context).size.width * 0.94,
        child: _buildContent(),
      ),
      actions: _buildActions(),
    );
  }

  Widget _buildContent() {
    if (_loading) {
      return const SizedBox(
        height: 80,
        child: Center(child: CircularProgressIndicator()),
      );
    }

    if (_loadError != null) {
      return Padding(
        padding: const EdgeInsets.symmetric(vertical: 16),
        child: Text(_loadError!, style: const TextStyle(color: Colors.red)),
      );
    }

    return ConstrainedBox(
      constraints: BoxConstraints(
        maxHeight: MediaQuery.of(context).size.height * 0.72,
      ),
      child: SingleChildScrollView(
        padding: const EdgeInsets.only(top: 5),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          mainAxisSize: MainAxisSize.min,
          children: [
            if (_saveError != null)
              Padding(
                padding: const EdgeInsets.only(bottom: 10),
                child: Text(
                  _saveError!,
                  style: const TextStyle(color: Colors.red, fontSize: 12),
                ),
              ),
            _WeightUnitDropdown(
              value: _weightUnit,
              onChanged: _onWeightUnitChanged,
            ),
            const SizedBox(height: 8),
            _settingsRow(
              left: _buildTextField(
                controller: _incrementsPrimaryCtrl,
                label: _unitLabel('Primary Increment'),
                keyboardType:
                    const TextInputType.numberWithOptions(decimal: true),
              ),
              right: _buildTextField(
                controller: _incrementsSecondaryCtrl,
                label: _unitLabel('Secondary Increment'),
                keyboardType:
                    const TextInputType.numberWithOptions(decimal: true),
              ),
            ),
            const SizedBox(height: 3),
            const Text(
              'Secondary Increment is optional — leave blank for a single-step '
              'weight grid.',
              style: TextStyle(fontSize: 11, color: Colors.white54),
            ),
            const SizedBox(height: 8),
            _settingsRow(
              left: _buildTextField(
                controller: _weeklyFrequencyCtrl,
                label: 'Weekly Frequency',
                keyboardType: TextInputType.number,
                onChanged: (_) {
                  _syncSessionControllersToFrequency();
                  setState(() {});
                },
              ),
              right: const SizedBox.shrink(),
            ),
            const SizedBox(height: 8),
            _buildDropdown(
              label: 'Periodisation Reps Model',
              value: _periodizationModel,
              items: ExerciseModelRegistry.repModels,
              onChanged: (v) {
                final wasSignature = _isDupSignature;
                _periodizationModel = v;
                if (_isDupSignature != wasSignature) {
                  _populateRepTargets(_existingSettings);
                } else {
                  _syncSessionControllersToFrequency();
                }
                setState(() {});
              },
            ),
            const SizedBox(height: 8),
            _buildRepTargetsSection(),
            const SizedBox(height: 10),
            _buildDropdown(
              label: 'Periodisation RIR Model',
              value: _rirModel,
              items: ExerciseModelRegistry.rirModels,
              onChanged: (v) => setState(() => _rirModel = v),
            ),
            const SizedBox(height: 8),
            _buildRirPlanSection(),
            const SizedBox(height: 10),
            _buildDropdown(
              label: 'Progression Model',
              value: _progressionModel,
              items: ExerciseModelRegistry.progressionModels,
              onChanged: (v) => setState(() => _progressionModel = v),
            ),
            const SizedBox(height: 10),
            Row(
              crossAxisAlignment: CrossAxisAlignment.center,
              children: [
                Expanded(
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    mainAxisSize: MainAxisSize.min,
                    children: [
                      Row(
                        children: [
                          Flexible(
                            child: Text(
                              'Show velocity input',
                              style: const TextStyle(fontSize: 14),
                              maxLines: 1,
                              overflow: TextOverflow.ellipsis,
                            ),
                          ),
                          const SizedBox(width: 4),
                          Tooltip(
                            message:
                                'We recommend using a Vitruve Velocity Encoder or GymAware Encoder.',
                            triggerMode: TooltipTriggerMode.tap,
                            child: const Icon(
                              Icons.info_outline,
                              size: 15,
                              color: Colors.white54,
                            ),
                          ),
                        ],
                      ),
                      const SizedBox(height: 2),
                      const Text(
                        'Adds a Vel. field so you can manually record bar speed if you track it.',
                        style: TextStyle(fontSize: 11, color: Colors.white54),
                        maxLines: 2,
                        overflow: TextOverflow.ellipsis,
                      ),
                    ],
                  ),
                ),
                Switch.adaptive(
                  value: _showVelocityField,
                  onChanged: (v) => setState(() => _showVelocityField = v),
                ),
              ],
            ),
            const SizedBox(height: 10),
            ExerciseFormulaField(uid: widget.uid, exerciseId: widget.exerciseId,
              selection: _formulaEdit, onSelected: (f) => setState(() => _formulaEdit = f)),
            _buildIndexFooter(),
            const SizedBox(height: 8),
          ],
        ),
      ),
    );
  }

  Widget _buildRepTargetsSection() {
    _syncSessionControllersToFrequency();

    if (_isDupSignature) {
      return Column(
        children: [
          _settingsRow(
            left: _buildTextField(
              controller: _repTargetCtrls['min'] ??= TextEditingController(),
              label: 'Min Reps',
              keyboardType: TextInputType.number,
            ),
            right: _buildTextField(
              controller: _repTargetCtrls['max'] ??= TextEditingController(),
              label: 'Max Reps',
              keyboardType: TextInputType.number,
            ),
          ),
          const SizedBox(height: 8),
          _settingsRow(
            left: _buildTextField(
              controller: _defaultSetsCtrl,
              label: 'Default Set Count',
              keyboardType: TextInputType.number,
              onChanged: (_) => setState(() {}),
            ),
            right: const SizedBox.shrink(),
          ),
        ],
      );
    }

    final entries = _repTargetCtrls.entries.toList()
      ..sort((a, b) {
        final ai = int.tryParse(a.key.replaceAll('instance', '')) ?? 0;
        final bi = int.tryParse(b.key.replaceAll('instance', '')) ?? 0;
        return ai.compareTo(bi);
      });

    if (entries.isEmpty) {
      return const Text(
        'Set weekly frequency to populate rep targets.',
        style: TextStyle(fontSize: 12, color: Colors.white54),
      );
    }

    final activeKey = 'instance$_resolvedActiveInstanceNumber';
    String slotLabel(String key) {
      final num = key.replaceAll('instance', '');
      return key == activeKey
          ? 'Reps Session $num · Active'
          : 'Reps Session $num';
    }

    return Column(
      children: [
        for (int i = 0; i < entries.length; i += 2) ...[
          _settingsRow(
            left: _buildTextField(
              controller: entries[i].value,
              label: slotLabel(entries[i].key),
            ),
            right: i + 1 < entries.length
                ? _buildTextField(
                    controller: entries[i + 1].value,
                    label: slotLabel(entries[i + 1].key),
                  )
                : const SizedBox.shrink(),
          ),
          if (i + 2 < entries.length) const SizedBox(height: 8),
        ],
      ],
    );
  }

  /// 1-based RIR session number to highlight, or null when no highlight should
  /// be shown. Mirrors [BB3PlannedExerciseService.getRirFromPlan] session
  /// selection exactly: resolves against the actual rirPlan map using the
  /// current-week → week1 fallback, then the requested-session → session1
  /// fallback. Returns null only when the caller supplied no source index.
  int? get _activeRirSessionNumber {
    // The caller's session index (the effective WES2 RIR selection) wins; a
    // resolved instance supplies the RIR session only when none is given.
    final n = widget.activeRirSessionIndex ??
        (widget.activeInstance == null
            ? null
            : widget.activeInstance!.rirSessionIndex + 1);
    if (n == null) return null;
    final rirPlan = _existingSettings['rirPlan'];
    if (rirPlan is! Map) return 1; // matches getRirFromPlan's session1 default
    final weekData = (rirPlan[_weekKey] ?? rirPlan['week1']);
    if (weekData is! Map) return 1;
    return weekData.containsKey('session$n') ? n : 1;
  }

  Widget _buildRirPlanSection() {
    _syncSessionControllersToFrequency();

    final count = _sessionCount.clamp(1, 14);
    if (_rirPlanCtrls.isEmpty) {
      return const Text(
        'Set weekly frequency to populate RIR targets.',
        style: TextStyle(fontSize: 12, color: Colors.white54),
      );
    }

    final activeSession = _activeRirSessionNumber;

    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        for (int i = 1; i <= count; i++) ...[
          if (i > 1) const SizedBox(height: 5),
          Builder(
            builder: (context) {
              final group = Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                mainAxisSize: MainAxisSize.min,
                children: [
                  Text(
                    'Session $i',
                    style: const TextStyle(fontSize: 11, color: Colors.white54),
                  ),
                  const SizedBox(height: 2),
                  LayoutBuilder(
                    builder: (context, constraints) {
                      const double minFieldWidth = 60;
                      const double gap = 4;
                      final sc = _setCountForSession(i);

                      Widget field(int s) => _buildRirTextField(
                            controller: _rirPlanCtrls['session${i}_set$s'] ??
                                TextEditingController(),
                            label: 'S$s',
                          );

                      Widget rowOf(int from, int to) => Row(
                            children: [
                              for (int s = from; s <= to; s++) ...[
                                if (s > from) const SizedBox(width: gap),
                                Expanded(child: field(s)),
                              ],
                            ],
                          );

                      // All sets fit on one row when sc <= 4 and width allows.
                      final allOnOneRow = sc <= 4 &&
                          constraints.maxWidth >=
                              minFieldWidth * sc + gap * (sc - 1);

                      if (allOnOneRow) return rowOf(1, sc);

                      // Chunks of up to 4 per row.
                      final rows = <Widget>[];
                      for (int start = 1; start <= sc; start += 4) {
                        final end = (start + 3).clamp(start, sc);
                        if (rows.isNotEmpty) {
                          rows.add(const SizedBox(height: gap));
                        }
                        rows.add(rowOf(start, end));
                      }
                      return Column(
                        crossAxisAlignment: CrossAxisAlignment.start,
                        children: rows,
                      );
                    },
                  ),
                ],
              );

              // Subtle 1px border around the RIR session the hint engine uses.
              // Display-only; never changes or saves any RIR value.
              if (activeSession != i) return group;
              return Container(
                padding: const EdgeInsets.fromLTRB(8, 6, 8, 8),
                decoration: BoxDecoration(
                  border: Border.all(
                    color: Theme.of(context)
                        .colorScheme
                        .secondary
                        .withValues(alpha: 0.6),
                    width: 1,
                  ),
                  borderRadius: BorderRadius.circular(6),
                ),
                child: group,
              );
            },
          ),
        ],
      ],
    );
  }

  void _syncSessionControllersToFrequency() {
    final count = _sessionCount.clamp(1, 14).toInt();

    if (_isDupSignature) {
      _repTargetCtrls.putIfAbsent('min', () => TextEditingController());
      _repTargetCtrls.putIfAbsent('max', () => TextEditingController());

      final removeKeys =
          _repTargetCtrls.keys.where((k) => k != 'min' && k != 'max').toList();
      for (final k in removeKeys) {
        _repTargetCtrls.remove(k)?.dispose();
      }
    } else {
      final wanted = <String>{
        for (int i = 1; i <= count; i++) 'instance$i',
      };

      for (int i = 1; i <= count; i++) {
        _repTargetCtrls.putIfAbsent(
          'instance$i',
          () => TextEditingController(),
        );
      }

      final removeKeys =
          _repTargetCtrls.keys.where((k) => !wanted.contains(k)).toList();
      for (final k in removeKeys) {
        _repTargetCtrls.remove(k)?.dispose();
      }
    }

    final wantedRir = <String>{};
    for (int i = 1; i <= count; i++) {
      final sc = _setCountForSession(i);
      for (int s = 1; s <= sc; s++) {
        wantedRir.add('session${i}_set$s');
      }
    }

    for (int i = 1; i <= count; i++) {
      final sc = _setCountForSession(i);
      for (int s = 1; s <= sc; s++) {
        _rirPlanCtrls.putIfAbsent(
          'session${i}_set$s',
          () => TextEditingController(),
        );
      }
    }

    final removeRirKeys =
        _rirPlanCtrls.keys.where((k) => !wantedRir.contains(k)).toList();
    for (final k in removeRirKeys) {
      _rirPlanCtrls.remove(k)?.dispose();
    }
  }

  Widget _settingsRow({
    required Widget left,
    required Widget right,
  }) {
    return Row(
      children: [
        Expanded(child: left),
        const SizedBox(width: 8),
        Expanded(child: right),
      ],
    );
  }

  Widget _buildIndexFooter() {
    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 8),
      decoration: BoxDecoration(
        border: Border.all(color: Colors.white24),
        borderRadius: BorderRadius.circular(6),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Text(
            'Current global rep target instance: $_globalInstanceDisplay',
            style: const TextStyle(fontSize: 12, color: Colors.white70),
            maxLines: 1,
            overflow: TextOverflow.ellipsis,
          ),
          const SizedBox(height: 3),
          Text(
            'Current weekly rep target instance: $_weeklyInstanceDisplay of $_sessionCount',
            style: const TextStyle(fontSize: 12, color: Colors.white70),
            maxLines: 1,
            overflow: TextOverflow.ellipsis,
          ),
          const SizedBox(height: 3),
          Text(
            'Current microcycle rep target instance: $_microcycleInstanceDisplay',
            style: const TextStyle(fontSize: 12, color: Colors.white70),
            maxLines: 1,
            overflow: TextOverflow.ellipsis,
          ),
          const SizedBox(height: 3),
          Text(
            'Exercise type: ${_exerciseType ?? 'Not set'}',
            style: const TextStyle(fontSize: 12, color: Colors.white70),
            maxLines: 1,
            overflow: TextOverflow.ellipsis,
          ),
        ],
      ),
    );
  }

  Widget _buildDropdown({
    required String label,
    required String? value,
    required List<String> items,
    required void Function(String?) onChanged,
  }) {
    return SizedBox(
      height: 48,
      child: DropdownButtonFormField<String>(
        initialValue: value,
        isExpanded: true,
        decoration: InputDecoration(
          labelText: label,
          floatingLabelBehavior: FloatingLabelBehavior.always,
          isDense: true,
          filled: true,
          fillColor: Theme.of(context).cardTheme.color ??
              Theme.of(context).colorScheme.surface,
          contentPadding:
              const EdgeInsets.symmetric(horizontal: 10, vertical: 10),
          border: OutlineInputBorder(borderRadius: BorderRadius.circular(6)),
        ),
        items: items
            .map(
              (s) => DropdownMenuItem(
                value: s,
                child: Text(
                  s,
                  style: const TextStyle(fontSize: 13),
                  overflow: TextOverflow.ellipsis,
                  maxLines: 1,
                ),
              ),
            )
            .toList(),
        onChanged: onChanged,
      ),
    );
  }

  Widget _buildTextField({
    required TextEditingController controller,
    required String label,
    TextInputType? keyboardType,
    ValueChanged<String>? onChanged,
  }) {
    return SizedBox(
      height: 48,
      child: TextField(
        controller: controller,
        keyboardType: keyboardType,
        onChanged: onChanged,
        style: const TextStyle(fontSize: 14),
        decoration: InputDecoration(
          labelText: label,
          floatingLabelBehavior: FloatingLabelBehavior.always,
          isDense: true,
          filled: true,
          fillColor: Theme.of(context).cardTheme.color ??
              Theme.of(context).colorScheme.surface,
          contentPadding:
              const EdgeInsets.symmetric(horizontal: 10, vertical: 12),
          border: OutlineInputBorder(borderRadius: BorderRadius.circular(6)),
        ),
      ),
    );
  }

  /// Compact variant of [_buildTextField] for RIR set fields only.
  /// Shorter height and tighter padding to reduce vertical space in the RIR section.
  Widget _buildRirTextField({
    required TextEditingController controller,
    required String label,
  }) {
    return SizedBox(
      height: 40,
      child: TextField(
        controller: controller,
        keyboardType: const TextInputType.numberWithOptions(decimal: true),
        style: const TextStyle(fontSize: 13),
        decoration: InputDecoration(
          labelText: label,
          floatingLabelBehavior: FloatingLabelBehavior.always,
          isDense: true,
          filled: true,
          fillColor: Theme.of(context).cardTheme.color ??
              Theme.of(context).colorScheme.surface,
          contentPadding:
              const EdgeInsets.symmetric(horizontal: 8, vertical: 8),
          border: OutlineInputBorder(borderRadius: BorderRadius.circular(6)),
        ),
      ),
    );
  }

  List<Widget> _buildActions() {
    if (_loading || _loadError != null) {
      return [
        TextButton(
          onPressed: () => Navigator.of(context).pop(),
          child: const Text('Close'),
        ),
      ];
    }
    return [
      TextButton(
        onPressed: _saving ? null : _close,
        child: const Text('Cancel'),
      ),
      TextButton(
        onPressed: (_saving || (!_settingsUsable && _formulaEdit == null))
            ? null
            : _save,
        child: _saving
            ? const SizedBox(
                width: 16,
                height: 16,
                child: CircularProgressIndicator(strokeWidth: 2),
              )
            : const Text('Save'),
      ),
    ];
  }
}

/// Kilograms (kg) / Pounds (lb) for one exercise. The same
/// `exerciseSettings.weightUnit` leaf Block Planner 2 edits.
class _WeightUnitDropdown extends StatelessWidget {
  const _WeightUnitDropdown({required this.value, required this.onChanged});

  final ExerciseWeightUnit value;
  final ValueChanged<ExerciseWeightUnit> onChanged;

  @override
  Widget build(BuildContext context) {
    return DropdownButtonFormField<ExerciseWeightUnit>(
      key: const ValueKey('wes2-weight-unit'),
      initialValue: value,
      isDense: true,
      decoration: const InputDecoration(
        labelText: 'Weight unit',
        isDense: true,
      ),
      items: <DropdownMenuItem<ExerciseWeightUnit>>[
        for (final ExerciseWeightUnit u in ExerciseWeightUnit.values)
          DropdownMenuItem<ExerciseWeightUnit>(
            value: u,
            child: Text(u.choiceLabel),
          ),
      ],
      onChanged: (ExerciseWeightUnit? u) {
        if (u != null) onChanged(u);
      },
    );
  }
}
