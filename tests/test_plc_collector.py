from contextlib import contextmanager
import json
from pathlib import Path
import socket
import struct
from tempfile import TemporaryDirectory
from threading import Event, Thread
import unittest
from unittest.mock import MagicMock, patch

from server.operation import AbbObservation, PlcObservation, Workcell
from server.plc_collector import (
    AREA_DB,
    AREA_I,
    AREA_M,
    AREA_Q,
    PlcCollectorManager,
    PlcCollectorUpdate,
    S7Client,
    WebPlcSampler,
    infer_plc_stage,
    poll_plc_once,
    unpack_bits,
)
from server.plc_web import WebPlcClient, WebPlcCredentials, WebPlcError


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
        self.assertEqual(infer_plc_stage({"I1.3": 1}), "dispense")
        self.assertEqual(infer_plc_stage({"Q1.5": 1}), "inspect")
        self.assertEqual(infer_plc_stage({"Q8.4": 1}), "cure")
        self.assertEqual(infer_plc_stage({"M12.2": 1}), "gantry")

    def test_s7_client_poll_and_workcell_integration(self):
        # I0.2=start, I1.3=robot gripper closed. Q1.6 is the glue syringe clamp.
        i_mem = bytes([0x05, 0x08, 0x04, 0x00, 0x00])
        q_mem = bytearray(13)
        q_mem[1] = 0x40   # Q1.6 = 1
        q_mem[12] = 0x20  # Q12.5 = 1
        m_mem = bytearray(21)
        m_mem[0] = 0x06   # M0.1=1 (auto), M0.2=1 (running)
        m_mem[3] = 0x10   # MB3 robot external start flags
        v700 = bytearray(11)
        struct.pack_into(">ff", v700, 2, -315.25, 63.5)
        v700[10] = 0x02   # V710.1 = 1 (Y homed)
        v800 = bytearray(11)
        struct.pack_into(">ff", v800, 2, -125.5, 37.5)
        v800[10] = 0x02   # V810.1 = 1 (Z homed)
        v1500 = bytes([0, 0, 2, 0, 0x01, 0x02, 0, 4])
        v4200 = bytearray(32)
        struct.pack_into(">I", v4200, 16, 0x12345678)

        memory = {
            (AREA_I, 0, 0, 5): i_mem,
            (AREA_Q, 0, 0, 13): bytes(q_mem),
            (AREA_M, 0, 0, 21): bytes(m_mem),
            (AREA_DB, 1, 600, 11): bytes(11),
            (AREA_DB, 1, 700, 11): bytes(v700),
            (AREA_DB, 1, 800, 11): bytes(v800),
            (AREA_DB, 1, 1500, 8): v1500,
            (AREA_DB, 1, 1600, 2): bytes(2),
            (AREA_DB, 1, 4200, 32): bytes(v4200),
        }

        with mock_s7_plc(memory) as port, TemporaryDirectory() as tmp:
            with S7Client("127.0.0.1", port) as client:
                obs, summary = poll_plc_once(client, {})
            self.assertTrue(obs.running)
            self.assertEqual(obs.stage, "dispense")
            self.assertTrue(obs.cycleId.startswith("LIVE-"))
            self.assertEqual(obs.io["I0.0"], 1)
            self.assertEqual(obs.io["I0.2"], 1)
            self.assertEqual(obs.io["Q1.6"], 1)
            self.assertEqual(obs.io["Q12.5"], 1)
            self.assertEqual(obs.io["M0.1"], 1)
            self.assertEqual(obs.io["V710.1"], 1)
            self.assertEqual(obs.io["V810.1"], 1)
            self.assertEqual(obs.io["V1502.1"], 1)
            self.assertNotIn("VD702", obs.io)
            self.assertEqual(obs.registers["MB3"], 16)
            self.assertEqual(obs.registers["VW1504"], 258)
            self.assertEqual(obs.registers["VB1507"], 4)
            self.assertEqual(obs.registers["VD4216"], 0x12345678)
            self.assertEqual({address: obs.registers[address] for address in ("VD702", "VD706", "VD802", "VD806")},
                             {"VD702": -315.25, "VD706": 63.5, "VD802": -125.5, "VD806": 37.5})
            self.assertEqual(summary["mode"], "auto")
            self.assertTrue(summary["yHomed"])
            self.assertTrue(summary["zHomed"])

            cell = Workcell(Path(tmp) / "workcell.json")
            cell.observe("plc", obs)
            snap = cell.snapshot()
            self.assertEqual(snap["workcell"]["plc"], "online")
            self.assertEqual(snap["plcIO"]["Q12.5"], 1)
            self.assertEqual(snap["plcRegisters"]["VD802"], -125.5)
            self.assertIsNone(snap["frame"])

            manager = PlcCollectorManager(cell, Path(tmp) / "plc.json")
            res = manager.test(PlcCollectorUpdate(host="127.0.0.1", port=port))
            self.assertTrue(res["ok"])
            self.assertEqual(res["mode"], "auto")
            self.assertEqual(res["pointCount"], 408)
            self.assertEqual(res["registerCount"], 58)
            self.assertEqual(res["yAxisSpeed"], 63.5)
            self.assertEqual(res["zAxisSpeed"], 37.5)

    def test_non_finite_axis_sample_keeps_other_values(self):
        y_axis = bytes(2) + struct.pack(">ff", float("nan"), 1.5) + bytes(1)
        with mock_s7_plc({(AREA_DB, 1, 700, 11): y_axis}) as port:
            with S7Client("127.0.0.1", port) as client:
                obs, summary = poll_plc_once(client)
        self.assertNotIn("VD702", obs.registers)
        self.assertIsNone(summary["yAxisPos"])
        self.assertEqual(obs.registers["VD706"], 1.5)

    def test_web_sampling_batches_reads_and_refreshes_background_registers_less_often(self):
        values = {"ID0": 0x05000000, "MD0": 0x06000010, "VB710": 2,
                  "VD702": int.from_bytes(struct.pack(">f", -315.25), "big"), "VD4216": 25}
        connection = MagicMock()
        requests = []

        def response():
            body = json.loads(connection.request.call_args.args[2])
            method = body["method"]
            params = body["params"]
            requests.append((method, len(params) if isinstance(params, list) else 0))
            if method == "login":
                result = {"cookie": "test-session"}
            elif method == "get_permission":
                result = {"permission": {"write": True}}
            elif method == "read":
                self.assertEqual(connection.request.call_args.args[3]["Cookie"], "Session-Id=test-session")
                result = {"data": [{"var": item["var"], "code": 0, "value": values.get(item["var"], 0)}
                                   for item in params]}
            else:
                result = {"code": 0}
            reply = MagicMock(status=200)
            reply.__enter__.return_value = reply
            reply.read.return_value = json.dumps({"id": body["id"], "result": result}).encode()
            return reply

        connection.getresponse.side_effect = response
        with patch("server.plc_web._PlcHttpsConnection", return_value=connection), \
             patch("server.plc_collector.time.monotonic", return_value=100.0) as clock:
            sampler = WebPlcSampler(WebPlcClient("localhost", WebPlcCredentials("user", "digest")))
            try:
                first, summary = sampler.poll()
                self.assertEqual((summary["pointCount"], summary["registerCount"]), (408, 58))
                self.assertTrue(summary["webWriteAllowed"])
                self.assertEqual((first.io["I0.2"], first.io["V710.1"], first.registers["MB3"]), (1, 1, 16))
                self.assertEqual(first.registers["VD702"], -315.25)
                self.assertEqual(first.registers["VD4216"], 25)

                values.update(VD702=0, VD4216=30)
                clock.return_value = 100.5
                second, _ = sampler.poll()
                self.assertEqual(second.registers["VD702"], 0)
                self.assertEqual(second.registers["VD4216"], 25)
                self.assertEqual(requests, [("login", 0), ("get_permission", 0), ("read", 32),
                                            ("read", 32), ("read", 15), ("read", 30)])

                clock.return_value = 104.0
                third, _ = sampler.poll()
                self.assertEqual(third.registers["VD4216"], 30)
            finally:
                sampler.close()
        self.assertEqual(requests[-1], ("logout", 0))

    def test_vision_write_is_visit_scoped_and_sends_done_after_the_exclusive_result(self):
        with TemporaryDirectory() as tmp:
            cell = Workcell(Path(tmp) / "workcell.json")
            manager = PlcCollectorManager(cell, Path(tmp) / "plc.json")
            robot = AbbObservation(running=False, joints=[0] * 6, tcpM=[0, 0, 0], goShuchu=1)

            def pcb():
                cell.observe("abb", robot.model_copy(update={"goShuchu": 2}))
                cell.observe("abb", robot.model_copy(update={"goShuchu": 4}))
                return cell.vision_target()

            cell.observe("plc", PlcObservation(io={"M0.0": 1, "I0.0": 0, "I0.3": 0}, running=False))
            cell.observe("abb", robot)
            cycle, visit = pcb()
            manager.offer_vision_result(cycle, visit, "RO", "ok")
            self.assertEqual(manager.vision_write_status()["state"], "read-only")
            manager.config = manager.config.model_copy(update={"accessMode": "read-write"})
            connection = MagicMock()
            writes = []
            reject = set()

            def response():
                method = json.loads(connection.request.call_args.args[2])
                if method["method"] == "write":
                    params = method["params"]
                    writes.append({item["var"]: item["value"] for item in params})
                    out = [{"var": item["var"], "code": 3004 if item["var"] in reject else 0} for item in params]
                else:
                    out = []
                reply = MagicMock(status=200)
                reply.__enter__.return_value = reply
                reply.read.return_value = json.dumps({"id": method["id"], "result": {"data": out}}).encode()
                return reply

            connection.getresponse.side_effect = response
            with patch("server.plc_web._PlcHttpsConnection", return_value=connection):
                client = WebPlcClient("localhost", WebPlcCredentials("test", "digest"))
            client._cookie = "Session-Id=test"
            with self.assertRaises(WebPlcError):
                client.write_vision_bits({"M10.4": 1})
            client.write_allowed = True
            with self.assertRaises(ValueError):
                client.write_vision_bits({"Q8.6": 1})
            sampler = WebPlcSampler(client)
            sample = PlcObservation(io={"M0.0": 1, "M10.4": 1, "M10.5": 1}, running=False)

            cell.observe("abb", robot.model_copy(update={"goShuchu": 5}))
            cycle, visit = pcb()
            manager.offer_vision_result(cycle, visit, "NG", "ng")
            manager._service_vision(sampler, sample, manager.config)
            self.assertEqual(writes, [{"M10.4": 0}, {"M10.5": 0, "M10.6": 1}, {"M10.4": 1}])
            self.assertEqual(manager.vision_write_status()["state"], "sent")
            manager.offer_vision_result(cycle, visit, "DUPLICATE", "ok")
            manager._service_vision(sampler, sample, manager.config)
            self.assertEqual(len(writes), 3)

            cell.observe("abb", robot.model_copy(update={"goShuchu": 6}))
            manager._service_vision(sampler, sample, manager.config)
            manager._service_vision(sampler, sample, manager.config)
            self.assertEqual(writes[3:], [{"M10.4": 0}, {"M10.5": 0, "M10.6": 0}])
            cycle, visit = pcb()
            manager.offer_vision_result(cycle, visit, "FAIL", "ok")
            reject.add("M10.6")
            manager._service_vision(sampler, sample, manager.config)
            self.assertEqual(writes[5:], [{"M10.4": 0}, {"M10.5": 1, "M10.6": 0}])
            self.assertEqual(manager.vision_write_status()["state"], "failed")

            cell.observe("abb", robot.model_copy(update={"goShuchu": 5}))
            cycle, visit = pcb()
            manager.offer_vision_result(cycle, visit, "STOP", "ng")
            cell.observe("plc", PlcObservation(io={"M0.0": 1, "I0.3": 1}, running=False))
            manager._service_vision(sampler, sample, manager.config)
            self.assertEqual(manager.vision_write_status()["state"], "expired")
            self.assertEqual(len(writes), 7)


if __name__ == "__main__":
    unittest.main()
