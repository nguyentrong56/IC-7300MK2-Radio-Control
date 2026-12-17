# Builds the radio drivers as shared libraries into build/drivers/.
#   make -C drivers            build
#   make -C drivers fuzz       run the parser fuzz tests (sanitizers on)
#   make -C drivers clean
# Linux is the reference platform; macOS builds .dylib files.

CC      ?= cc
CFLAGS  ?= -O2 -g
override CFLAGS += -std=c11 -fPIC -fvisibility=hidden -Wall -Wextra -Wpedantic -Wshadow -Wno-unused-parameter -Iinclude -Icommon
OUT     ?= ../build/drivers

ifeq ($(shell uname -s),Darwin)
SO := dylib
LDFLAGS += -dynamiclib
else
SO := so
LDFLAGS += -shared
endif
LDLIBS += -lm

COMMON_SRC := common/json.c
COMMON_HDR := include/radio_driver.h common/json.h

ICOM_SRC := icom-civ/icom_civ.c icom-civ/link.c $(COMMON_SRC)
ICOM_HDR := icom-civ/link.h $(COMMON_HDR)

SNMP_SRC := snmp-generic/snmp_generic.c snmp-generic/ber.c $(COMMON_SRC)
SNMP_HDR := snmp-generic/ber.h $(COMMON_HDR)

all: $(OUT)/icom-civ.$(SO) $(OUT)/snmp-generic.$(SO)

$(OUT)/icom-civ.$(SO): $(ICOM_SRC) $(ICOM_HDR)
	@mkdir -p $(OUT)
	$(CC) $(CFLAGS) $(LDFLAGS) -o $@ $(ICOM_SRC) $(LDLIBS)

$(OUT)/snmp-generic.$(SO): $(SNMP_SRC) $(SNMP_HDR)
	@mkdir -p $(OUT)
	$(CC) $(CFLAGS) $(LDFLAGS) -o $@ $(SNMP_SRC) $(LDLIBS)

# Feeds the drivers' parsers random and mutated input with AddressSanitizer
# and UndefinedBehaviorSanitizer on: any out-of-bounds read or undefined
# behaviour aborts the run.
FUZZ_FLAGS := -std=c11 -O1 -g -fsanitize=address,undefined -fno-sanitize-recover=all -fno-omit-frame-pointer -Iinclude -Icommon
FUZZ_ITER  ?= 200000

fuzz: $(OUT)/fuzz-parsers
	$(OUT)/fuzz-parsers $(FUZZ_ITER)

$(OUT)/fuzz-parsers: tests/fuzz_parsers.c snmp-generic/ber.c icom-civ/link.c $(COMMON_SRC) $(SNMP_HDR) $(ICOM_HDR)
	@mkdir -p $(OUT)
	$(CC) $(FUZZ_FLAGS) -o $@ tests/fuzz_parsers.c snmp-generic/ber.c icom-civ/link.c $(COMMON_SRC) -lm

clean:
	rm -f $(OUT)/icom-civ.so $(OUT)/icom-civ.dylib $(OUT)/snmp-generic.so $(OUT)/snmp-generic.dylib $(OUT)/fuzz-parsers

.PHONY: all clean fuzz
