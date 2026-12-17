package civ

// Icom sends numbers as packed BCD: two decimal digits per byte.
// Frequencies are least significant byte first; levels, channels and most
// other numbers are most significant byte first.

// ToBCD packs 0..99 into one byte.
func ToBCD(n int) byte { return byte((n/10)<<4 | n%10) }

// FromBCD unpacks one byte; ok is false if a nibble is not a digit.
func FromBCD(b byte) (int, bool) {
	hi, lo := b>>4, b&0x0F
	if hi > 9 || lo > 9 {
		return 0, false
	}
	return int(hi)*10 + int(lo), true
}

// EncodeBCD writes n as nbytes of BCD, most significant byte first.
func EncodeBCD(n, nbytes int) []byte {
	out := make([]byte, nbytes)
	for i := nbytes - 1; i >= 0; i-- {
		out[i] = ToBCD(n % 100)
		n /= 100
	}
	return out
}

// DecodeBCD reads BCD bytes, most significant byte first.
func DecodeBCD(b []byte) (int, bool) {
	n := 0
	for _, x := range b {
		v, ok := FromBCD(x)
		if !ok {
			return 0, false
		}
		n = n*100 + v
	}
	return n, true
}

// EncodeFreq returns the 5-byte frequency, least significant byte first:
// 14.074.000 Hz -> 00 40 07 14 00.
func EncodeFreq(hz uint64) []byte {
	out := make([]byte, 5)
	for i := 0; i < 5; i++ {
		out[i] = ToBCD(int(hz % 100))
		hz /= 100
	}
	return out
}

// DecodeFreq reads a 5-byte frequency.
func DecodeFreq(b []byte) (uint64, bool) {
	if len(b) != 5 {
		return 0, false
	}
	var hz uint64
	for i := 4; i >= 0; i-- {
		v, ok := FromBCD(b[i])
		if !ok {
			return 0, false
		}
		hz = hz*100 + uint64(v)
	}
	return hz, true
}

// EncodeLevel returns a 0..255 level as 2 BCD bytes: 128 -> 01 28.
func EncodeLevel(v int) []byte { return EncodeBCD(v, 2) }

// DecodeLevel reads a 0..255 level.
func DecodeLevel(b []byte) (int, bool) {
	if len(b) != 2 {
		return 0, false
	}
	v, ok := DecodeBCD(b)
	if !ok || v > 255 {
		return 0, false
	}
	return v, true
}
