package manager

import (
	"encoding/json"
	"fmt"
	"math"
	"sort"
	"time"

	"radiocontrol/devicemanager/driver"
)

// Keys that move where the radio transmits.
var txMovers = []string{"rx.freq_hz", "tx.freq_hz", "split.enabled", "xit.enabled", "rit.offset_hz", "vfo.active", "memory.channel"}

// writeRank orders writes: unkey first, then what moves the VFO, then the
// frequency, then mode before the filter and width (their tables depend on
// the mode), then everything else, and keying last.
func writeRank(kv driver.KeyValue) int {
	switch kv.Key {
	case "ptt":
		if kv.Value.Bool {
			return 100
		}
		return -1
	case "vfo.active":
		return 0
	case "memory.channel":
		return 1
	case "split.enabled":
		return 2
	case "rx.freq_hz":
		return 3
	case "tx.freq_hz":
		return 4
	case "mode":
		return 5
	case "rx.filter":
		return 6
	case "mode.data":
		return 7
	case "rx.bandwidth_hz":
		return 8
	}
	return 10
}

type checked struct {
	violations []Violation
	diff       []DiffEntry
	next       Values
}

// checkLocked runs every rule on a changeset without touching the radio.
// d.mu must be held.
func (d *Device) checkLocked(cs Changeset, forApply bool) checked {
	var out checked
	add := func(v Violation) { out.violations = append(out.violations, v) }

	if d.caps == nil || d.conn == ConnOffline || d.conn == ConnDisabled || d.conn == ConnConnecting {
		msg := "The radio is not connected."
		if v, ok := d.values["radio.powered"]; ok && !v.Bool {
			msg = "The radio is switched off. Power it on first."
		}
		add(Violation{Code: VNotConnected, Message: msg})
	}
	if !d.holdsLocked(cs.ControlToken) {
		add(d.noControlLocked())
	}
	if cs.ExpectedVersion != d.version {
		add(Violation{Code: VVersionConflict, Message: fmt.Sprintf("The radio changed after you loaded it (version %d, now %d).", cs.ExpectedVersion, d.version)})
	}
	if forApply && d.rateLimitedLocked() {
		add(Violation{Code: VRateLimited, Message: "Too many commands. Slow down for a moment."})
	}
	if len(cs.Changes) == 0 {
		add(Violation{Code: VInvalidValue, Message: "Nothing to change."})
	}
	if d.caps == nil {
		return out
	}

	mode := d.values["mode"].Str
	if m, ok := cs.Changes["mode"]; ok && m.Type == driver.Enum {
		mode = m.Str
	}
	valid := Values{}
	keys := make([]string, 0, len(cs.Changes))
	for k := range cs.Changes {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	for _, key := range keys {
		v := cs.Changes[key]
		p := d.cat.Param(key)
		if p == nil {
			add(Violation{key, VUnknownKey, key + " is not a known setting."})
			continue
		}
		pc, ok := d.caps.Params[key]
		if !ok {
			add(Violation{key, VUnsupported, fmt.Sprintf("The %s has no %s.", d.caps.Identity.Model, p.Label)})
			continue
		}
		if p.Access == "ro" || pc.Access == "ro" {
			add(Violation{key, VReadOnly, p.Label + " is read-only."})
			continue
		}
		if nv, ok := normalize(p, v); ok {
			v = nv
		}
		if bad := checkValue(p, pc, v, mode); bad != nil {
			add(*bad)
			continue
		}
		if key == "tx.power_w" && d.cfg.Safety.MaxTXPowerW > 0 && v.Real > d.cfg.Safety.MaxTXPowerW {
			add(Violation{key, VPowerLimit, fmt.Sprintf("TX power is limited to %s W.", fmtNum(d.cfg.Safety.MaxTXPowerW))})
			continue
		}
		valid[key] = v
	}

	next := d.project(valid)
	// AM limits carrier power: lower the setting with the mode change.
	if pc, ok := d.caps.Params["tx.power_w"]; ok {
		if _, set := valid["tx.power_w"]; !set {
			_, max, _ := pc.limits(next["mode"].Str)
			if max != nil && next["tx.power_w"].Real > *max {
				next["tx.power_w"] = Value{Type: driver.Real, Real: *max}
			}
		}
	}

	// Band plan: refuse anything that would transmit, or prepare to, outside it.
	hz := txHz(next)
	keying := next["ptt"].Bool
	_, pttChange := valid["ptt"]
	transmitting := keying || d.values["status.transmitting"].Bool
	movesTx := false
	for _, k := range txMovers {
		if _, ok := valid[k]; ok {
			movesTx = true
		}
	}
	_, memChange := valid["memory.channel"]
	switch {
	case memChange && transmitting:
		add(Violation{"memory.channel", VInvalidValue, "Stop transmitting before recalling a memory."})
	case (keying && pttChange) || (transmitting && movesTx):
		culprit := "rx.freq_hz"
		if pttChange {
			culprit = "ptt"
		} else if next["split.enabled"].Bool {
			culprit = "tx.freq_hz"
		}
		if bp := d.bandPlanViolation(hz, culprit); bp != nil {
			add(*bp)
		}
	case next["split.enabled"].Bool:
		_, txSet := valid["tx.freq_hz"]
		_, splitSet := valid["split.enabled"]
		if txSet || splitSet {
			if bp := d.bandPlanViolation(hz, "tx.freq_hz"); bp != nil {
				add(*bp)
			}
		}
	}
	if pttChange && keying && d.values["status.transmitting"].Bool && !d.values["ptt"].Bool {
		add(Violation{"ptt", VInvalidValue, "Wait for the antenna tuner to finish."})
	}
	if band := findRange(hz, d.cfg.Safety.TXAllowed); band != nil && band.MaxPowerW > 0 {
		if _, set := valid["tx.power_w"]; set && next["tx.power_w"].Real > band.MaxPowerW {
			add(Violation{"tx.power_w", VPowerLimit, fmt.Sprintf("%s allows at most %s W.", band.Label, fmtNum(band.MaxPowerW))})
		}
	}

	for k, after := range next {
		if d.cat.isStatus(k) {
			continue
		}
		before, had := d.values[k]
		if had && before.Equal(after) {
			continue
		}
		risk := "rx"
		if p := d.cat.Param(k); p != nil {
			risk = p.Risk
		}
		e := DiffEntry{Key: k, After: after, Risk: risk}
		if had {
			b := before
			e.Before = &b
		}
		out.diff = append(out.diff, e)
	}
	sort.Slice(out.diff, func(i, j int) bool { return out.diff[i].Key < out.diff[j].Key })
	out.next = next
	return out
}

// project is the state after the (validated) changes, as far as it can be
// known before writing: a VFO change swaps in the other VFO's frequency.
func (d *Device) project(changes Values) Values {
	next := Values{}
	for k, v := range d.values {
		next[k] = v
	}
	if v, ok := changes["vfo.active"]; ok && v.Str != next["vfo.active"].Str {
		next["rx.freq_hz"], next["tx.freq_hz"] = next["tx.freq_hz"], next["rx.freq_hz"]
	}
	for k, v := range changes {
		next[k] = v
	}
	return next
}

func (d *Device) bandPlanViolation(hz int64, key string) *Violation {
	allowed := d.cfg.Safety.TXAllowed
	if inRanges(hz, allowed) {
		return nil
	}
	hint := ""
	if len(allowed) > 0 {
		dist := func(r FreqRange) int64 {
			switch {
			case hz < r.MinHz:
				return r.MinHz - hz
			case hz > r.MaxHz:
				return hz - r.MaxHz
			}
			return 0
		}
		best := allowed[0]
		for _, r := range allowed[1:] {
			if dist(r) < dist(best) {
				best = r
			}
		}
		hint = fmt.Sprintf(" The nearest allowed range is %s (%s – %s).", best.Label, formatMHz(best.MinHz), formatMHz(best.MaxHz))
	}
	if len(allowed) == 0 {
		hint = " This station may not transmit."
	}
	return &Violation{key, VBandPlan, fmt.Sprintf("%s is outside your band plan, so the radio will not transmit there.%s", formatMHz(hz), hint)}
}

// validate is the dry run.
func (d *Device) validate(cs Changeset) Result {
	d.mu.Lock()
	c := d.checkLocked(cs, false)
	d.mu.Unlock()
	status := StatusValidated
	if len(c.violations) > 0 {
		status = StatusRejected
	}
	return Result{ChangesetID: newID("cs"), Status: status, Diff: c.diff, Violations: c.violations}
}

// apply runs on the device goroutine.
func (d *Device) apply(cs Changeset) Result {
	start := time.Now()
	res := Result{ChangesetID: newID("cs")}
	finish := func() Result {
		d.mu.Lock()
		res.NewVersion = d.version
		d.mu.Unlock()
		res.LatencyMs = uint32(time.Since(start).Milliseconds())
		return res
	}
	d.mu.Lock()
	c := d.checkLocked(cs, true)
	d.mu.Unlock()
	res.Diff = c.diff
	if len(c.violations) > 0 || d.inst == nil {
		res.Status, res.Violations = StatusRejected, c.violations
		return finish()
	}
	if len(c.diff) == 0 {
		res.Status = StatusApplied
		return finish()
	}
	actor := cs.Actor

	writes := make([]driver.KeyValue, 0, len(c.diff))
	before := map[string]*Value{}
	for _, e := range c.diff {
		writes = append(writes, driver.KeyValue{Key: e.Key, Value: e.After})
		before[e.Key] = e.Before
	}
	sort.SliceStable(writes, func(i, j int) bool { return writeRank(writes[i]) < writeRank(writes[j]) })

	applied, err := d.inst.Set(writes)
	if err != nil {
		failed := writes[applied].Key
		res.Status = StatusFailed
		res.Violations = append(res.Violations, driverViolation(failed, err, d.cat))
		res.Verification = append(res.Verification, Check{Check: "write " + failed, Passed: false, Detail: err.Error()})
		res.Verification = append(res.Verification, d.restore(writes[:applied], before)...)
		d.refreshAndEmit(SourceRollback, &actor, res.ChangesetID)
		return finish()
	}

	// Read back everything: a change can move other settings too.
	changed, rerr := d.refresh()
	if rerr != nil {
		res.Status = StatusFailed
		res.Verification = append(res.Verification, Check{Check: "read back", Passed: false, Detail: rerr.Error()})
		res.Violations = append(res.Violations, driverViolation("", rerr, d.cat))
		return finish()
	}
	d.mu.Lock()
	ok := true
	for _, w := range writes {
		got, have := d.values[w.Key]
		pass := have && closeEnough(got, w.Value)
		detail := ""
		if !pass {
			ok = false
			detail = fmt.Sprintf("wrote %v, the radio reports %v", w.Value, got)
		}
		res.Verification = append(res.Verification, Check{Check: "read back " + w.Key, Passed: pass, Detail: detail})
	}
	keyed := d.values["ptt"].Bool
	_, keyedNow := cs.Changes["ptt"]
	d.mu.Unlock()
	if len(changed) > 0 {
		d.emitState(changed, SourceClient, &actor, res.ChangesetID)
	}

	// Keying into a bad antenna fails verification.
	if ok && keyed && keyedNow {
		time.Sleep(swrSettle)
		if m, err := d.inst.Get([]string{"meter.swr"}); err == nil {
			swr := m["meter.swr"].Real
			pass := swr <= d.cfg.Safety.SWRAlarm
			detail := fmt.Sprintf("SWR %.1f", swr)
			if !pass {
				ok = false
				detail = fmt.Sprintf("SWR %.1f is above %.1f: tune the antenna first", swr, d.cfg.Safety.SWRAlarm)
			}
			res.Verification = append(res.Verification, Check{Check: "SWR while transmitting", Passed: pass, Detail: detail})
			d.mu.Lock()
			d.meters["meter.swr"] = math.Round(swr*100) / 100
			d.mu.Unlock()
		}
	}
	if ok {
		res.Status = StatusApplied
		return finish()
	}
	res.Verification = append(res.Verification, d.restore(writes, before)...)
	d.refreshAndEmit(SourceRollback, &Actor{Type: "system", ID: "rollback"}, res.ChangesetID)
	res.Status = StatusRolledBack
	return finish()
}

// restore writes the previous values back, unkeying first.
func (d *Device) restore(written []driver.KeyValue, before map[string]*Value) []Check {
	var back []driver.KeyValue
	for i := len(written) - 1; i >= 0; i-- {
		if b := before[written[i].Key]; b != nil {
			back = append(back, driver.KeyValue{Key: written[i].Key, Value: *b})
		}
	}
	if len(back) == 0 {
		return nil
	}
	sort.SliceStable(back, func(i, j int) bool { return writeRank(back[i]) < writeRank(back[j]) })
	if _, err := d.inst.Set(back); err != nil {
		return []Check{{Check: "rollback", Passed: false, Detail: err.Error()}}
	}
	return []Check{{Check: "rollback", Passed: true, Detail: "previous values restored"}}
}

func closeEnough(a, b Value) bool {
	if x, ok := number(a); ok {
		if y, ok := number(b); ok {
			return math.Abs(x-y) <= 0.5
		}
	}
	return a.Equal(b)
}

// driverViolation explains a driver failure to the person who asked.
func driverViolation(key string, err error, cat *Catalog) Violation {
	label := key
	if p := cat.Param(key); p != nil {
		label = p.Label
	}
	switch driver.StatusOf(err) {
	case driver.Rejected:
		msg := "The radio refused the change."
		if label != "" {
			msg = fmt.Sprintf("The radio refused to change %s.", label)
		}
		return Violation{key, VInvalidValue, msg}
	case driver.Range:
		return Violation{key, VOutOfRange, fmt.Sprintf("The radio cannot set %s to that value.", label)}
	case driver.Unsupported, driver.ReadOnly:
		return Violation{key, VUnsupported, fmt.Sprintf("The radio cannot change %s.", label)}
	case driver.WrongType:
		return Violation{key, VWrongType, fmt.Sprintf("%s has the wrong type.", label)}
	case driver.Timeout, driver.Comm:
		return Violation{key, VNotConnected, "The radio did not answer. Check that it is on and connected."}
	case driver.Busy:
		return Violation{key, VInvalidValue, "The radio is busy. Try again in a moment."}
	}
	return Violation{key, VInvalidValue, err.Error()}
}

// action runs on the device goroutine.
func (d *Device) action(req ActionRequest) ActionResult {
	fail := func(v Violation) ActionResult { return ActionResult{OK: false, Violations: []Violation{v}} }
	a := d.cat.Action(req.Action)
	if a == nil {
		return fail(Violation{Code: VUnknownKey, Message: "Unknown action " + req.Action + "."})
	}
	d.mu.Lock()
	if d.caps == nil || !d.caps.hasAction(a.Name) {
		model := "radio"
		if d.caps != nil {
			model = d.caps.Identity.Model
		}
		d.mu.Unlock()
		return fail(Violation{Code: VUnsupported, Message: fmt.Sprintf("The %s cannot %s.", model, lower(a.Label))})
	}
	if !d.holdsLocked(req.ControlToken) {
		v := d.noControlLocked()
		d.mu.Unlock()
		return fail(v)
	}
	if d.rateLimitedLocked() {
		d.mu.Unlock()
		return fail(Violation{Code: VRateLimited, Message: "Too many commands. Slow down for a moment."})
	}
	online := d.conn == ConnOnline || d.conn == ConnDegraded
	if a.Name != "radio.power_on" && !online {
		d.mu.Unlock()
		return fail(Violation{Code: VNotConnected, Message: "The radio is switched off or not connected. Power it on first."})
	}
	transmitting := d.values["status.transmitting"].Bool || !d.keyedSince.IsZero()
	hz := txHz(d.values)
	var memRange *struct{ First, Last int }
	if d.caps.MemoryChannels != nil {
		memRange = &struct{ First, Last int }{d.caps.MemoryChannels.First, d.caps.MemoryChannels.Last}
	}
	d.mu.Unlock()
	if d.inst == nil {
		return fail(Violation{Code: VNotConnected, Message: "The radio is not connected."})
	}

	if a.Transmits {
		if transmitting {
			return fail(Violation{Code: VInvalidValue, Message: "The radio is already transmitting."})
		}
		if bp := d.bandPlanViolation(hz, a.Name); bp != nil {
			return fail(*bp)
		}
	}
	if a.Name == "memory.write" {
		var args struct {
			Channel *float64 `json:"channel"`
		}
		_ = json.Unmarshal([]byte(orEmpty(req.ArgsJSON)), &args)
		if memRange != nil && (args.Channel == nil || *args.Channel != math.Trunc(*args.Channel) || int(*args.Channel) < memRange.First || int(*args.Channel) > memRange.Last) {
			return fail(Violation{Key: "channel", Code: VOutOfRange, Message: fmt.Sprintf("Channel must be %d–%d.", memRange.First, memRange.Last)})
		}
	}
	if a.Name == "radio.power_off" {
		d.poweredOff = true
		if d.isKeyed() {
			d.unkey("power-off")
		}
	}
	result, err := d.inst.Action(a.Name, req.ArgsJSON)
	if err != nil {
		if a.Name == "radio.power_off" {
			d.poweredOff = false
		}
		return fail(driverViolation("", err, d.cat))
	}
	out := ActionResult{OK: true, ResultJSON: result}
	actor := req.Actor
	switch a.Name {
	case "atu.tune":
		out.ResultJSON = fmt.Sprintf(`{"freq_hz":%d}`, hz)
		d.refreshAndEmit(SourceClient, &actor, "")
	case "radio.power_off":
		d.setConn(ConnOffline, "the radio is switched off")
	case "radio.power_on":
		// The radio takes a while to start; the link reports when it answers.
		d.needRefresh = true
	default:
		d.refreshAndEmit(SourceClient, &actor, "")
	}
	return out
}

func lower(s string) string {
	if s == "" {
		return s
	}
	return string(s[0]|0x20) + s[1:]
}

func orEmpty(s string) string {
	if s == "" {
		return "{}"
	}
	return s
}
