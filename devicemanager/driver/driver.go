// Package driver loads radio drivers (shared libraries implementing
// drivers/include/radio_driver.h) and calls them.
//
// An Instance is not safe for concurrent use: the ABI requires every call
// for one instance to come from a single thread, one at a time. Use it from
// one goroutine locked to its OS thread (see Thread).
package driver

/*
#cgo CFLAGS: -I${SRCDIR}/../../drivers/include -std=c11
#cgo linux LDFLAGS: -ldl
#include "shim.h"
*/
import "C"

import (
	"errors"
	"fmt"
	"runtime"
	"runtime/cgo"
	"sync"
	"unsafe"
)

// ABIMajor is the driver ABI major version this host speaks.
const ABIMajor = C.RD_ABI_VERSION_MAJOR

// Type is a value type (rd_type).
type Type int

const (
	Int    Type = C.RD_TYPE_INT
	Real   Type = C.RD_TYPE_REAL
	Bool   Type = C.RD_TYPE_BOOL
	Enum   Type = C.RD_TYPE_ENUM
	String Type = C.RD_TYPE_STRING
)

func (t Type) String() string {
	switch t {
	case Int:
		return "int"
	case Real:
		return "real"
	case Bool:
		return "bool"
	case Enum:
		return "enum"
	case String:
		return "string"
	}
	return fmt.Sprintf("type(%d)", int(t))
}

// Value is a typed value. Only the field for Type is used.
type Value struct {
	Type Type
	Int  int64
	Real float64
	Bool bool
	Str  string // Enum and String
}

// KeyValue is one value to write.
type KeyValue struct {
	Key   string
	Value Value
}

func (v Value) String() string {
	switch v.Type {
	case Int:
		return fmt.Sprint(v.Int)
	case Real:
		return fmt.Sprint(v.Real)
	case Bool:
		return fmt.Sprint(v.Bool)
	}
	return v.Str
}

// Equal compares type and value.
func (v Value) Equal(o Value) bool {
	if v.Type != o.Type {
		return false
	}
	switch v.Type {
	case Int:
		return v.Int == o.Int
	case Real:
		return v.Real == o.Real
	case Bool:
		return v.Bool == o.Bool
	}
	return v.Str == o.Str
}

// EventKind is rd_event_kind.
type EventKind int

const (
	EventState     EventKind = C.RD_EVENT_STATE
	EventTelemetry EventKind = C.RD_EVENT_TELEMETRY
	EventAlarm     EventKind = C.RD_EVENT_ALARM
	EventLink      EventKind = C.RD_EVENT_LINK
)

// Event is something the driver reported from inside Poll, Set or Action.
type Event struct {
	Kind   EventKind
	Values []KeyValue
}

// Status is rd_status.
type Status int

const (
	OK          Status = C.RD_OK
	InvalidArg  Status = C.RD_E_INVALID_ARG
	UnknownKey  Status = C.RD_E_UNKNOWN_KEY
	Unsupported Status = C.RD_E_UNSUPPORTED
	ReadOnly    Status = C.RD_E_READ_ONLY
	WrongType   Status = C.RD_E_WRONG_TYPE
	Range       Status = C.RD_E_RANGE
	Rejected    Status = C.RD_E_REJECTED
	Timeout     Status = C.RD_E_TIMEOUT
	Comm        Status = C.RD_E_COMM
	Busy        Status = C.RD_E_BUSY
	NoMem       Status = C.RD_E_NOMEM
	Internal    Status = C.RD_E_INTERNAL
)

var statusNames = map[Status]string{
	InvalidArg: "INVALID_ARG", UnknownKey: "UNKNOWN_KEY", Unsupported: "UNSUPPORTED", ReadOnly: "READ_ONLY",
	WrongType: "WRONG_TYPE", Range: "RANGE", Rejected: "REJECTED", Timeout: "TIMEOUT", Comm: "COMM",
	Busy: "BUSY", NoMem: "NOMEM", Internal: "INTERNAL",
}

func (s Status) String() string {
	if n, ok := statusNames[s]; ok {
		return n
	}
	return fmt.Sprintf("status(%d)", int(s))
}

// Error is a failed driver call.
type Error struct {
	Op      string
	Status  Status
	Message string
}

func (e *Error) Error() string {
	return fmt.Sprintf("%s: %s: %s", e.Op, e.Status, e.Message)
}

// StatusOf returns the driver status of err, or OK if it is not a driver error.
func StatusOf(err error) Status {
	var de *Error
	if errors.As(err, &de) {
		return de.Status
	}
	return OK
}

// Driver is a loaded driver library.
type Driver struct {
	ptr     *C.rd_driver
	ID      string
	Version string
	Path    string
}

var (
	loadMu sync.Mutex
	loaded = map[string]*Driver{}
)

// Load opens a driver library (once per path) and checks its ABI version.
func Load(path string) (*Driver, error) {
	loadMu.Lock()
	defer loadMu.Unlock()
	if d, ok := loaded[path]; ok {
		return d, nil
	}
	cpath := C.CString(path)
	defer C.free(unsafe.Pointer(cpath))
	var cerr *C.char
	ptr := C.shim_load(cpath, &cerr)
	if ptr == nil {
		msg := "unknown error"
		if cerr != nil {
			msg = C.GoString(cerr)
		}
		return nil, fmt.Errorf("load driver %s: %s", path, msg)
	}
	if major := uint32(ptr.abi_version) >> 16; major != ABIMajor {
		return nil, fmt.Errorf("driver %s speaks ABI %d, this device manager speaks %d", path, major, ABIMajor)
	}
	if uintptr(ptr.struct_size) < unsafe.Sizeof(C.rd_driver{}) {
		return nil, fmt.Errorf("driver %s has a short function table", path)
	}
	d := &Driver{ptr: ptr, ID: C.GoString(ptr.driver_id), Version: C.GoString(ptr.driver_version), Path: path}
	loaded[path] = d
	return d, nil
}

// Handlers receive what the driver reports. They run on the instance's thread,
// inside Poll, Set or Action, and must not call the instance.
type Handlers struct {
	Event func(Event)
	Log   func(level int, msg string)
}

// Instance is one connected radio.
type Instance struct {
	d      *Driver
	ctx    *C.rd_ctx
	host   *C.rd_host
	handle cgo.Handle
	h      Handlers
	closed bool
}

// Open creates an instance. configJSON holds "profile" and "connection".
func (d *Driver) Open(configJSON string, h Handlers) (*Instance, error) {
	inst := &Instance{d: d, h: h}
	inst.handle = cgo.NewHandle(inst)
	inst.host = C.shim_new_host(C.uintptr_t(inst.handle))
	if inst.host == nil {
		inst.handle.Delete()
		return nil, errors.New("out of memory")
	}
	ccfg := C.CString(configJSON)
	defer C.free(unsafe.Pointer(ccfg))
	var ctx *C.rd_ctx
	rc := Status(C.shim_open(d.ptr, inst.host, ccfg, &ctx))
	if rc != OK || ctx == nil {
		C.free(unsafe.Pointer(inst.host))
		inst.handle.Delete()
		return nil, &Error{Op: "open", Status: rc, Message: "the driver refused the configuration (see its log)"}
	}
	inst.ctx = ctx
	return inst, nil
}

func (i *Instance) fail(op string, rc C.int) error {
	return &Error{Op: op, Status: Status(rc), Message: C.GoString(C.shim_last_error(i.d.ptr, i.ctx))}
}

// Driver returns the driver this instance belongs to.
func (i *Instance) Driver() *Driver { return i.d }

// Close disconnects. The instance cannot be used afterwards.
func (i *Instance) Close() {
	if i.closed {
		return
	}
	i.closed = true
	C.shim_close(i.d.ptr, i.ctx)
	C.free(unsafe.Pointer(i.host))
	i.handle.Delete()
}

// Describe returns the capabilities JSON.
func (i *Instance) Describe() (string, error) {
	var out *C.char
	if rc := C.shim_describe(i.d.ptr, i.ctx, &out); rc != 0 {
		return "", i.fail("describe", rc)
	}
	defer C.shim_free(i.d.ptr, unsafe.Pointer(out))
	return C.GoString(out), nil
}

// Get reads keys (params or meters).
func (i *Instance) Get(keys []string) (map[string]Value, error) {
	if len(keys) == 0 {
		return map[string]Value{}, nil
	}
	n := C.size_t(len(keys))
	ckeys := unsafe.Slice((**C.char)(C.calloc(n, C.size_t(unsafe.Sizeof((*C.char)(nil))))), len(keys))
	defer C.free(unsafe.Pointer(&ckeys[0]))
	for j, k := range keys {
		ckeys[j] = C.CString(k)
	}
	defer func() {
		for _, p := range ckeys {
			C.free(unsafe.Pointer(p))
		}
	}()
	out := (*C.rd_value)(C.calloc(n, C.size_t(unsafe.Sizeof(C.rd_value{}))))
	defer C.free(unsafe.Pointer(out))
	if rc := C.shim_get(i.d.ptr, i.ctx, (**C.char)(unsafe.Pointer(&ckeys[0])), n, out); rc != 0 {
		return nil, i.fail("get", rc)
	}
	vals := make(map[string]Value, len(keys))
	for j, k := range keys {
		vals[k] = goValue(C.shim_at(out, C.size_t(j)))
	}
	return vals, nil
}

// Set writes values in order. On failure, applied says how many were written.
func (i *Instance) Set(vals []KeyValue) (applied int, err error) {
	if len(vals) == 0 {
		return 0, nil
	}
	n := C.size_t(len(vals))
	arr := (*C.rd_value)(C.calloc(n, C.size_t(unsafe.Sizeof(C.rd_value{}))))
	defer C.free(unsafe.Pointer(arr))
	var strs []*C.char
	defer func() {
		for _, s := range strs {
			C.free(unsafe.Pointer(s))
		}
	}()
	for j, kv := range vals {
		key := C.CString(kv.Key)
		strs = append(strs, key)
		var sv *C.char
		iv := C.int64_t(kv.Value.Int)
		if kv.Value.Type == Bool && kv.Value.Bool {
			iv = 1
		} else if kv.Value.Type == Bool {
			iv = 0
		}
		if kv.Value.Type == Enum || kv.Value.Type == String {
			sv = C.CString(kv.Value.Str)
			strs = append(strs, sv)
		}
		C.shim_set_value(arr, C.size_t(j), key, C.int(kv.Value.Type), iv, C.double(kv.Value.Real), sv)
	}
	var done C.size_t
	if rc := C.shim_set(i.d.ptr, i.ctx, arr, n, &done); rc != 0 {
		return int(done), i.fail("set", rc)
	}
	return int(done), nil
}

// Action runs a catalog action. argsJSON may be empty.
func (i *Instance) Action(name, argsJSON string) (string, error) {
	cname := C.CString(name)
	defer C.free(unsafe.Pointer(cname))
	var cargs *C.char
	if argsJSON != "" {
		cargs = C.CString(argsJSON)
		defer C.free(unsafe.Pointer(cargs))
	}
	var out *C.char
	if rc := C.shim_action(i.d.ptr, i.ctx, cname, cargs, &out); rc != 0 {
		return "", i.fail("action "+name, rc)
	}
	if out == nil {
		return "", nil
	}
	defer C.shim_free(i.d.ptr, unsafe.Pointer(out))
	return C.GoString(out), nil
}

// Poll does pending I/O for up to timeoutMs and delivers events.
func (i *Instance) Poll(timeoutMs int, meters bool) error {
	m := C.int(0)
	if meters {
		m = 1
	}
	if rc := C.shim_poll(i.d.ptr, i.ctx, C.int(timeoutMs), m); rc != 0 {
		return i.fail("poll", rc)
	}
	return nil
}

func goValue(v *C.rd_value) Value {
	out := Value{Type: Type(v._type)}
	switch out.Type {
	case Int:
		out.Int = int64(C.shim_val_i(v))
	case Real:
		out.Real = float64(C.shim_val_r(v))
	case Bool:
		out.Bool = C.shim_val_b(v) != 0
	default:
		if s := C.shim_val_s(v); s != nil {
			out.Str = C.GoString(s)
		}
	}
	return out
}

//export goOnEvent
func goOnEvent(handle C.uintptr_t, kind C.int, vals *C.rd_value, n C.size_t) {
	inst, ok := cgo.Handle(handle).Value().(*Instance)
	if !ok || inst.h.Event == nil {
		return
	}
	ev := Event{Kind: EventKind(kind)}
	for j := 0; j < int(n); j++ {
		v := C.shim_at(vals, C.size_t(j))
		ev.Values = append(ev.Values, KeyValue{Key: C.GoString(v.key), Value: goValue(v)})
	}
	inst.h.Event(ev)
}

//export goLog
func goLog(handle C.uintptr_t, level C.int, msg *C.char) {
	inst, ok := cgo.Handle(handle).Value().(*Instance)
	if !ok || inst.h.Log == nil {
		return
	}
	inst.h.Log(int(level), C.GoString(msg))
}

// Thread runs functions one at a time on a single OS thread, as the ABI
// requires for each instance.
type Thread struct {
	work chan func()
	done chan struct{}
}

// NewThread starts a thread.
func NewThread() *Thread {
	t := &Thread{work: make(chan func()), done: make(chan struct{})}
	go func() {
		runtime.LockOSThread()
		defer close(t.done)
		for f := range t.work {
			f()
		}
	}()
	return t
}

// Do runs f on the thread and waits for it.
func (t *Thread) Do(f func()) {
	ch := make(chan struct{})
	t.work <- func() {
		defer close(ch)
		f()
	}
	<-ch
}

// Stop ends the thread after the work in progress.
func (t *Thread) Stop() {
	close(t.work)
	<-t.done
}
