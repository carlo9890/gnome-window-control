#!/usr/bin/env python3
# SPDX-FileCopyrightText: 2026 hko9890
# SPDX-License-Identifier: MIT
"""A Wayland window that answers each new size when it is told to.

    ./tests/frame-client.py TITLE [--delay MS] [--one-for-all]

It answers each configure event with a commit of that size, MS milliseconds
after the event (default 0), one commit per event. With --one-for-all, one
commit answers every event that has come by then, as a client that was busy
does. It speaks the wire protocol itself: a toolkit decides on its own when it
answers, and an answer that comes too early hides what the suite tests.
"""

import argparse
import os
import select
import socket
import struct
import time

WIDTH, HEIGHT = 700, 500
MAX_WIDTH, MAX_HEIGHT = 7680, 4320
XRGB8888 = 1
DISPLAY = 1
REGISTRY = 2


class Client:
    def __init__(self, title, delay, one_for_all):
        self.delay = delay
        self.one_for_all = one_for_all
        self.next_id = REGISTRY
        self.globals = {}
        self.size = (WIDTH, HEIGHT)
        self.asked = (0, 0)
        self.answers = []       # (due time, serial, size), oldest first
        self.buffer = None
        self.socket = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self.socket.connect(os.path.join(os.environ["XDG_RUNTIME_DIR"], os.environ["WAYLAND_DISPLAY"]))
        self.received = b""

        self.send(DISPLAY, 1, "u", self.new_id())   # get_registry
        synced = self.new_id()
        self.send(DISPLAY, 0, "u", synced)          # sync
        while not self.read(synced):
            pass

        compositor = self.bind("wl_compositor", 4)
        shm = self.bind("wl_shm", 1)
        self.wm_base = self.bind("xdg_wm_base", 1)
        self.surface = self.new_id()
        self.send(compositor, 0, "u", self.surface)
        self.xdg_surface = self.new_id()
        self.send(self.wm_base, 2, "uu", self.xdg_surface, self.surface)
        self.toplevel = self.new_id()
        self.send(self.xdg_surface, 1, "u", self.toplevel)
        self.send(self.toplevel, 2, "s", title)     # set_title
        self.send(self.toplevel, 3, "s", "frame-client")    # set_app_id
        # Sparse, so only what a buffer shows takes memory.
        pixels = os.memfd_create("pixels")
        length = MAX_WIDTH * MAX_HEIGHT * 4
        os.ftruncate(pixels, length)
        self.pool = self.new_id()
        self.send(shm, 0, "ui", self.pool, length, fd=pixels)
        self.send(self.surface, 6, "")              # commit, to get the first configure

    def new_id(self):
        self.next_id += 1
        return self.next_id - 1

    def bind(self, interface, version):
        new = self.new_id()
        self.send(REGISTRY, 0, "usuu", self.globals[interface], interface, version, new)
        return new

    def send(self, target, opcode, signature, *values, fd=None):
        body = b""
        for kind, value in zip(signature, values):
            if kind == "s":
                text = value.encode() + b"\0"
                body += struct.pack("=I", len(text)) + text + b"\0" * (-len(text) % 4)
            else:
                body += struct.pack("=I" if kind == "u" else "=i", value)
        message = struct.pack("=II", target, (len(body) + 8) << 16 | opcode) + body
        if fd is None:
            self.socket.sendall(message)
        else:
            socket.send_fds(self.socket, [message], [fd])

    def read(self, synced=None):
        """Handle what has come; True once the callback `synced` has fired."""
        data = self.socket.recv(65536)
        if not data:
            raise SystemExit(0)
        self.received += data
        done = False
        while len(self.received) >= 8:
            target, word = struct.unpack_from("=II", self.received)
            if len(self.received) < word >> 16:
                break
            body, self.received = self.received[8:word >> 16], self.received[word >> 16:]
            done |= target == synced
            self.handle(target, word & 0xffff, body)
        return done

    def handle(self, target, opcode, body):
        if target == DISPLAY and opcode == 0:
            raise SystemExit(f"protocol error: {body}")
        if target == REGISTRY and opcode == 0:
            name, length = struct.unpack_from("=II", body)
            self.globals[body[8:8 + length - 1].decode()] = name
        elif not hasattr(self, "pool"):
            pass
        elif target == self.wm_base:
            self.send(self.wm_base, 3, "u", *struct.unpack("=I", body))     # pong
        elif target == self.toplevel and opcode == 0:
            self.asked = struct.unpack_from("=ii", body)
        elif target == self.toplevel and opcode == 1:
            raise SystemExit(0)
        elif target == self.xdg_surface:
            serial, = struct.unpack("=I", body)
            delay = self.delay if self.buffer else 0
            self.answers.append((time.monotonic() + delay, serial, self.asked))

    def answer(self, serial, size):
        self.size = tuple(new or old for new, old in zip(size, self.size))
        width, height = self.size
        self.send(self.xdg_surface, 4, "u", serial)     # ack_configure
        old, self.buffer = self.buffer, self.new_id()
        self.send(self.pool, 0, "uiiiiu", self.buffer, 0, width, height, width * 4, XRGB8888)
        self.send(self.surface, 1, "uii", self.buffer, 0, 0)    # attach
        self.send(self.surface, 2, "iiii", 0, 0, width, height)     # damage
        self.send(self.surface, 6, "")      # commit
        if old:
            self.send(old, 0, "")       # destroy

    def run(self):
        while True:
            now = time.monotonic()
            if self.answers and self.answers[0][0] <= now:
                if self.one_for_all:
                    del self.answers[:-1]
                _, serial, size = self.answers.pop(0)
                self.answer(serial, size)
                continue
            wait = self.answers[0][0] - now if self.answers else None
            if select.select([self.socket], [], [], wait)[0]:
                self.read()


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("title")
    parser.add_argument("--delay", type=int, default=0, metavar="MS")
    parser.add_argument("--one-for-all", action="store_true")
    arguments = parser.parse_args()
    Client(arguments.title, arguments.delay / 1000, arguments.one_for_all).run()
