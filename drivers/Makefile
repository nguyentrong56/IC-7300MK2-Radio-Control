# Builds the radio drivers as shared libraries into build/drivers/.
#   make -C drivers            build
#   make -C drivers clean
# Linux is the reference platform; macOS builds .dylib files.

CC      ?= cc
CFLAGS  ?= -O2 -g
override CFLAGS += -std=c11 -fPIC -fvisibility=hidden -Wall -Wextra -Wpedantic -Wshadow -Wno-unused-parameter -Iinclude
OUT     ?= ../build/drivers

ifeq ($(shell uname -s),Darwin)
SO := dylib
LDFLAGS += -dynamiclib
else
SO := so
LDFLAGS += -shared
endif
LDLIBS += -lm

ICOM_SRC := icom-civ/icom_civ.c icom-civ/link.c icom-civ/json.c
ICOM_HDR := include/radio_driver.h icom-civ/json.h icom-civ/link.h

all: $(OUT)/icom-civ.$(SO)

$(OUT)/icom-civ.$(SO): $(ICOM_SRC) $(ICOM_HDR)
	@mkdir -p $(OUT)
	$(CC) $(CFLAGS) $(LDFLAGS) -o $@ $(ICOM_SRC) $(LDLIBS)

clean:
	rm -f $(OUT)/icom-civ.so $(OUT)/icom-civ.dylib

.PHONY: all clean
