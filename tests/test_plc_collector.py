from contextlib import contextmanager
from pathlib import Path
import socket
import struct
from tempfile import TemporaryDirectory
from threading import Event, Thread
import unittest

from server.operation import Workcell
from server.plc_collector import (
    AREA_DB,
    AREA_I,
    AREA_M,
    AREA_Q,
    PlcCollectorManager,
    PlcCollectorUpdate,
    S7Client,
    infer_plc_stage,
    poll_plc_once,
    unpack_bits,
)


def _recv_exact(sock: socket.socket, n: int) -> bytes:
    buf = bytearray()
    while len(buf) < n:
        chunk = sock.recv(n - len(buf))
        if not chunk:
            raise EOFError
        buf.extend(chunk)
    return bytes(buf)


def _recv_tpkt(sock: socket.socket) -> bytes:
    hdr = _recv_exact(sock, 4)
    length = struct.unpack(">H", hdr[2:4])[0]
    return hdr + _recv_exact(sock, length - 4)


@contextmanager
def mock_s7_plc(memory: dict[tuple[int, int, int, int], bytes]):
    stop = Event()
    srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    srv.bind(("127.0.0.1", 0))
    srv.listen(4)
    srv.settimeout(0.2)
    port = srv.getsockname()[1]

    def handle(conn: socket.socket):
        conn.settimeout(2.0)
        try:
            while not stop.is_set():
                frame = _recv_tpkt(conn)
                # COTP CR
                if frame[5] == 0xE0:
                    cc_payload = bytes([
                        0x11, 0xD0, 0x00, 0x01, 0x00, 0x01, 0x00,
                        0xC0, 0x01, 0x0A,
                        0xC1, 0x02, 0x01, 0x00,
                        0xC2, 0x02, 0x02, 0x00,
                    ])
                    conn.sendall(struct.pack(">BBH", 0x03, 0x00, 4 + len(cc_payload)) + cc_payload)
                    continue
                # S7 messages start at byte 7
                pdu_ref = struct.unpack(">H", frame[11:13])[0]
                func = frame[17]
                if func == 0xF0:
                    params = struct.pack(">BBHHH", 0xF0, 0x00, 1, 1, 240)
                    s7 = struct.pack(">BBHHHHBB", 0x32, 0x03, 0x0000, pdu_ref, len(params), 0, 0, 0) + params
                    cotp = b"\x02\xF0\x80"
                    conn.sendall(struct.pack(">BBH", 0x03, 0x00, 4 + len(cotp) + len(s7)) + cotp + s7)
                elif func == 0x04:
                    item_count = frame[18]
                    pos = 19
                    data_part = bytearray()
                    for idx in range(item_count):
                        count = struct.unpack(">H", frame[pos + 4 : pos + 6])[0]
                        db_num = struct.unpack(">H", frame[pos + 6 : pos + 8])[0]
                        area = frame[pos + 8]
                        bit_addr = (frame[pos + 9] << 16) | (frame[pos + 10] << 8) | frame[pos + 11]
                        start_byte = bit_addr // 8
                        pos += 12
                        payload = memory.get((area, db_num, start_byte, count), bytes(count))
                        data_part.extend(struct.pack(">BBH", 0xFF, 0x04, len(payload) * 8))
                        data_part.extend(payload)
                        if idx + 1 < item_count and len(payload) % 2 == 1:
                            data_part.append(0x00)
                    params = bytes([0x04, item_count])
                    s7 = struct.pack(">BBHHHHBB", 0x32, 0x03, 0x0000, pdu_ref, len(params), len(data_part), 0, 0) + params + bytes(data_part)
                    cotp = b"\x02\xF0\x80"
                    conn.sendall(struct.pack(">BBH", 0x03, 0x00, 4 + len(cotp) + len(s7)) + cotp + s7)
        except (OSError, EOFError):
            pass
        finally:
            conn.close()

    def accept_loop():
        while not stop.is_set():
            try:
                conn, _ = srv.accept()
                Thread(target=handle, args=(conn,), daemon=True).start()
            except socket.timeout:
                continue
            except OSError:
                break

    thread = Thread(target=accept_loop, daemon=True)
    thread.start()
    try:
        yield port
    finally:
        stop.set()
        srv.close()
        thread.join(timeout=1.5)


class PlcCollectorTests(unittest.TestCase):
    def test_unpack_bits_and_stage_inference(self):
        bits = unpack_bits("Q", 12, bytes([0x20]))
        self.assertEqual(bits["Q12.5"], 1)
        self.assertEqual(bits["Q12.0"], 0)
        self.assertEqual(infer_plc_stage({"Q8.6": 1}), "infeed")
        self.assertEqual(infer_plc_stage({"Q1.6": 1}), "dispense")
        self.assertEqual(infer_plc_stage({"Q1.5": 1}), "inspect")
        self.assertEqual(infer_plc_stage({"Q8.4": 1}), "cure")
        self.assertEqual(infer_plc_stage({"Q1.7": 1}), "gantry")

    def test_s7_client_poll_and_workcell_integration(self):
        # I0.0=1 (e-stop closed), Q12.5=1 (gripper put), M0.1=1 (auto) + M0.2=1 (running), Q1.6=1 (dispense)
        i_mem = bytes([0x01, 0x00, 0x04, 0x00, 0x00])
        q_mem = bytearray(13)
        q_mem[1] = 0x40   # Q1.6 = 1
        q_mem[12] = 0x20  # Q12.5 = 1
        m_mem = bytearray(21)
        m_mem[0] = 0x06   # M0.1=1 (auto), M0.2=1 (running)
        v700 = bytearray(11)
        v700[10] = 0x02   # V710.1 = 1 (Y homed)
        v800 = bytearray(11)
        v800[10] = 0x02   # V810.1 = 1 (Z homed)

        memory = {
            (AREA_I, 0, 0, 5): i_mem,
            (AREA_Q, 0, 0, 13): bytes(q_mem),
            (AREA_M, 0, 0, 21): bytes(m_mem),
            (AREA_DB, 1, 600, 11): bytes(11),
            (AREA_DB, 1, 700, 11): bytes(v700),
            (AREA_DB, 1, 800, 11): bytes(v800),
            (AREA_DB, 1, 1600, 2): bytes(2),
        }

        with mock_s7_plc(memory) as port, TemporaryDirectory() as tmp:
            with S7Client("127.0.0.1", port) as client:
                obs, summary = poll_plc_once(client, {})
            self.assertTrue(obs.running)
            self.assertEqual(obs.stage, "dispense")
            self.assertTrue(obs.cycleId.startswith("LIVE-"))
            self.assertEqual(obs.io["I0.0"], 1)
            self.assertEqual(obs.io["Q1.6"], 1)
            self.assertEqual(obs.io["Q12.5"], 1)
            self.assertEqual(obs.io["M0.1"], 1)
            self.assertEqual(obs.io["V710.1"], 1)
            self.assertEqual(obs.io["V810.1"], 1)
            self.assertEqual(summary["mode"], "auto")
            self.assertTrue(summary["yHomed"])
            self.assertTrue(summary["zHomed"])

            cell = Workcell(Path(tmp) / "workcell.json")
            cell.observe("plc", obs)
            snap = cell.snapshot()
            self.assertEqual(snap["workcell"]["plc"], "online")
            self.assertEqual(snap["plcIO"]["Q12.5"], 1)

            manager = PlcCollectorManager(cell, Path(tmp) / "plc.json")
            res = manager.test(PlcCollectorUpdate(host="127.0.0.1", port=port))
            self.assertTrue(res["ok"])
            self.assertEqual(res["mode"], "auto")
            self.assertEqual(res["pointCount"], 336)


if __name__ == "__main__":
    unittest.main()
