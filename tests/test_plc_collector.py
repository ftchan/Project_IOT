from contextlib import contextmanager
import json
from pathlib import Path
import socket
import struct
from tempfile import TemporaryDirectory
from threading import Event, Thread
import unittest
from unittest.mock import MagicMock, patch

from fastapi import HTTPException

from server.operation import AbbObservation, PlcObservation, Workcell, stop_signal
from server.plc_collector import (
    AREA_DB,
    AREA_I,
    AREA_M,
    AREA_Q,
    PlcCollectorManager,
    PlcCollectorUpdate,
    S7Client,
    WebPlcSampler,
    WebPlcSettings,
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
    def test_saved_web_credentials_are_scoped_to_host_and_keep_password_private(self):
        with TemporaryDirectory() as tmp, patch.dict("os.environ", {}, clear=True):
            manager = PlcCollectorManager(Workcell(Path(tmp) / "workcell.json"), Path(tmp) / "plc.json")
            body = {"host": "192.0.2.1", "username": "operator", "password": "example-password"}
            status = manager.save_web_credentials(WebPlcSettings.model_validate(body))
            self.assertEqual(status, {"username": "operator", "hasPassword": True, "certificateSha256": ""})
            credentials = WebPlcCredentials.load(body["host"], manager.web_credentials_path)
            self.assertNotIn(body["password"], manager.web_credentials_path.read_text())
            self.assertNotIn(credentials.password_digest, repr(credentials))

            manager.save_web_credentials(WebPlcSettings.model_validate({**body, "host": "192.0.2.2"}))
            update = WebPlcSettings(host=body["host"], username="operator", certificateSha256="AA:" * 31 + "AA")
            self.assertEqual(manager.save_web_credentials(update)["certificateSha256"], "aa" * 32)
            stored = WebPlcCredentials.load(body["host"], manager.web_credentials_path)
            self.assertEqual(stored.password_digest, credentials.password_digest)
            self.assertTrue(manager.web_credentials_status("192.0.2.2")["hasPassword"])
            self.assertFalse(manager.web_credentials_status("192.0.2.3")["hasPassword"])
            with self.assertRaises(ValueError):
                manager.save_web_credentials(update.model_copy(update={"username": "another"}))

    def test_unpack_bits_and_stage_inference(self):
        bits = unpack_bits("Q", 12, bytes([0x20]))
        self.assertEqual(bits["Q12.5"], 1)
        self.assertEqual(bits["Q12.0"], 0)
        self.assertEqual(infer_plc_stage({"Q8.6": 1}), "infeed")
        self.assertEqual(infer_plc_stage({"I1.3": 1}), "infeed")
        self.assertEqual(infer_plc_stage({"M10.7": 1}), "inspect")
        self.assertEqual(infer_plc_stage({"Q8.4": 1}), "cure")
        self.assertEqual(infer_plc_stage({"Q1.7": 1}), "gantry")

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
            self.assertFalse(obs.running)
            self.assertIsNone(obs.stage)
            self.assertEqual(obs.cycleId, "")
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
            self.assertEqual(summary["mode"], "unknown")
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
            self.assertEqual(res["mode"], "unknown")
            self.assertEqual(res["pointCount"], 408)
            self.assertEqual(res["registerCount"], 66)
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
                  "VD702": int.from_bytes(struct.pack(">f", -315.25), "big"), "VD4216": 25,
                  "VD602": int.from_bytes(struct.pack(">f", 12.5), "big")}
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
             patch("server.plc_collector.time.monotonic", return_value=100.0) as clock, \
             patch("server.plc_collector.poll_plc_once", side_effect=ConnectionRefusedError):
            reader = MagicMock()
            sampler = WebPlcSampler(WebPlcClient("localhost", WebPlcCredentials("user", "digest")), reader)
            try:
                first, summary = sampler.poll()
                reader.close.assert_called_once()
                self.assertEqual(summary["readTransport"], "web")
                self.assertEqual((summary["pointCount"], summary["registerCount"]), (408, 66))
                self.assertTrue(summary["webWriteAllowed"])
                self.assertEqual((first.io["I0.2"], first.io["V710.1"], first.registers["MB3"]), (1, 1, 16))
                self.assertEqual(first.registers["VD702"], -315.25)
                self.assertEqual(first.registers["VD4216"], 25)
                self.assertEqual(first.registers["VD602"], 12.5)

                values.update(VD702=0, VD4216=30, VD908=int.from_bytes(struct.pack(">f", 145.0), "big"),
                              VD924=int.from_bytes(struct.pack(">f", 190.0), "big"))
                clock.return_value = 100.5
                second, _ = sampler.poll()
                self.assertEqual(second.registers["VD702"], 0)
                self.assertEqual(second.registers["VD4216"], 25)
                self.assertEqual((second.registers["VD908"], second.registers["VD924"]), (145.0, 190.0))
                self.assertEqual(requests, [("login", 0), ("get_permission", 0), ("read", 32),
                                            ("read", 32), ("read", 23), ("read", 32)])

                clock.return_value = 104.0
                third, _ = sampler.poll()
                self.assertEqual(third.registers["VD4216"], 30)
            finally:
                sampler.close()
        self.assertEqual(requests[-1], ("logout", 0))

    def test_read_write_mode_can_sample_over_s7_without_web_session_reads(self):
        web = MagicMock(write_allowed=True, session_recoveries=0, invalid_sessions=0)
        web.authenticate.return_value = True
        with mock_s7_plc({(AREA_I, 0, 0, 5): bytes([1, 0, 4, 0, 0])}) as port:
            sampler = WebPlcSampler(web, S7Client("127.0.0.1", port))
            try:
                for _ in range(3):
                    observation, summary = sampler.poll()
                    self.assertEqual(summary["readTransport"], "s7")
                    self.assertTrue(summary["webWriteAllowed"])
                    self.assertEqual(observation.io["I2.2"], 1)
                web.read.assert_not_called()
                web.authenticate.assert_called_once()
                web.close.assert_called_once()
                with sampler.write_session() as allowed:
                    self.assertTrue(allowed)
                self.assertEqual(web.authenticate.call_count, 2)
                self.assertEqual(web.close.call_count, 2)
            finally:
                sampler.close()

    def test_web_read_renews_an_invalid_session_once_without_retrying_writes(self):
        connection = MagicMock()
        calls = []
        reject_reads = False

        def response():
            _, _, raw, headers = connection.request.call_args.args
            request = json.loads(raw)
            method = request["method"]
            cookie = headers.get("Cookie")
            calls.append((method, cookie))
            payload = {"id": request["id"]}
            if method == "login":
                payload["result"] = {"cookie": "new-token"}
            elif method == "get_permission":
                payload["result"] = {"permission": {"write": True}}
            elif method == "write" or (method == "read" and (reject_reads or cookie != "Session-Id=new-token")):
                payload["error"] = {"code": 3003, "message": "Invalid session."}
            else:
                payload["result"] = {"data": [{"var": "IB4", "code": 0, "value": 1}]}
            reply = MagicMock(status=200)
            reply.__enter__.return_value = reply
            reply.read.return_value = json.dumps(payload).encode()
            return reply

        connection.getresponse.side_effect = response
        with patch("server.plc_web._PlcHttpsConnection", return_value=connection):
            client = WebPlcClient("localhost", WebPlcCredentials("user", "digest"))
        client._cookie = "Session-Id=expired"
        self.assertEqual(client.read(("IB4",)), {"IB4": 1})
        self.assertEqual(calls, [("read", "Session-Id=expired"), ("login", None),
                                 ("get_permission", "Session-Id=new-token"), ("read", "Session-Id=new-token")])
        self.assertEqual(client.session_recoveries, 1)
        with self.assertRaises(WebPlcError) as rejected:
            client.write_vision_bits({"M10.4": 1})
        self.assertEqual(rejected.exception.code, 3003)
        self.assertEqual(calls[4:], [("write", "Session-Id=new-token")])

        reject_reads = True
        with self.assertRaises(WebPlcError) as repeated:
            client.read(("IB4",))
        self.assertEqual(repeated.exception.code, 3003)
        self.assertEqual(calls[5:], [("read", "Session-Id=new-token"), ("login", None),
                                    ("get_permission", "Session-Id=new-token"), ("read", "Session-Id=new-token")])
        self.assertEqual(client.session_recoveries, 1)

    def test_hmi_speed_uses_fresh_manual_idle_state_and_verifies_readback(self):
        with TemporaryDirectory() as tmp:
            cell = Workcell(Path(tmp) / "workcell.json")
            manager = PlcCollectorManager(cell, Path(tmp) / "plc.json")
            manager.config = manager.config.model_copy(update={"accessMode": "read-write"})
            connection = MagicMock()
            memory = {"MB0": 1, "VB700": 0, "VB800": 0, "VD706": 0, "VD806": 0,
                      "VD602": int.from_bytes(struct.pack(">f", 20), "big")}
            writes = []
            apply_write = True

            def response():
                request = json.loads(connection.request.call_args.args[2])
                data = []
                for point in request["params"]:
                    address = point["var"]
                    result = {"var": address, "code": 0}
                    if request["method"] == "write":
                        writes.append(point)
                        if apply_write:
                            memory[address] = int.from_bytes(struct.pack(">f", point["value"]), "big")
                    else:
                        result["value"] = memory[address]
                    data.append(result)
                reply = MagicMock(status=200)
                reply.__enter__.return_value = reply
                reply.read.return_value = json.dumps({"id": request["id"], "result": {"data": data}}).encode()
                return reply

            connection.getresponse.side_effect = response
            with patch("server.plc_web._PlcHttpsConnection", return_value=connection):
                client = WebPlcClient("localhost", WebPlcCredentials("test", "digest"))
            client._cookie = "Session-Id=mock"
            manager.connected = True
            manager._hmi_session = (WebPlcSampler(client), manager.config, cell.live_access_token())

            with self.assertRaises(HTTPException) as denied:
                manager.set_hmi_speed("VD602", 10, 20)
            self.assertEqual(denied.exception.status_code, 403)
            client.write_allowed = True
            for address, value, expected in (("Q8.4", 1, 1), ("VD602", 21, 20), ("VD602", 10, 19)):
                with self.assertRaises(HTTPException):
                    manager.set_hmi_speed(address, value, expected)
            memory["VB700"] = 2
            with self.assertRaises(HTTPException):
                manager.set_hmi_speed("VD602", 10, 20)
            memory["VB700"] = 0
            self.assertEqual(writes, [])
            self.assertEqual(manager.set_hmi_speed("VD602", 10, 20), {"address": "VD602", "value": 10})
            self.assertEqual(writes, [{"var": "VD602", "mode": "float", "value": 10}])
            memory["VD4004"] = int.from_bytes(struct.pack(">f", 40), "big")
            memory["VB4008"] = 2
            with self.assertRaises(HTTPException) as test_active:
                manager.set_hmi_speed("VD4004", 30, 40)
            self.assertEqual(test_active.exception.status_code, 409)
            self.assertEqual(len(writes), 1)
            memory["VB4008"] = 0
            self.assertEqual(manager.set_hmi_speed("VD4004", 30, 40), {"address": "VD4004", "value": 30})
            self.assertEqual(writes[-1], {"var": "VD4004", "mode": "float", "value": 30})
            apply_write = False
            with self.assertRaises(HTTPException) as mismatch:
                manager.set_hmi_speed("VD602", 5, 10)
            self.assertIn("回读值", mismatch.exception.detail)

    @patch("server.plc_collector.time.monotonic", return_value=100.0)
    def test_vision_done_pulse_is_scoped_to_one_inspection(self, clock):
        for case in ("held", "new-visit", "stop", "retry", "home", "finished", "reject"):
            with self.subTest(case=case), TemporaryDirectory() as tmp:
                clock.return_value = 100.0
                cell = Workcell(Path(tmp) / "workcell.json")
                manager = PlcCollectorManager(cell, Path(tmp) / "plc.json")
                manager.config = manager.config.model_copy(update={"enabled": True, "accessMode": "read-write"})
                robot = AbbObservation(running=True, joints=[0] * 6, tcpM=[0] * 3, opMode="AUTO", goShuchu=4)
                cell.observe("abb", robot)
                bits = {stop_signal: 1, "M10.4": 0, "M10.5": 0, "M10.6": 0, "M10.7": 1}
                client = MagicMock(write_allowed=True)
                client.write_vision_bits.side_effect = bits.update
                sampler = WebPlcSampler(client)

                def poll():
                    observation = PlcObservation(running=False, io=bits.copy())
                    cell.observe("plc", observation)
                    return manager._service_vision(sampler, observation, manager.config)

                poll()
                manager.offer_vision_result(*cell.vision_target(), "first", "ng")
                self.assertEqual(poll(), 101.)
                self.assertEqual((bits["M10.6"], bits["M10.4"]), (1, 0))
                clock.return_value = 101.1
                self.assertEqual(poll(), 102.1)
                self.assertEqual((bits["M10.6"], bits["M10.4"]), (1, 1))
                if case == "new-visit":
                    cell.observe("abb", robot.model_copy(update={"goShuchu": 3}))
                    cell.observe("abb", robot)
                    manager.offer_vision_result(*cell.vision_target(), "second", "ok")
                    clock.return_value = 101.7
                    self.assertEqual(poll(), 102.1)
                elif case in ("finished", "reject"):
                    cell.observe("abb", robot.model_copy(update={"goShuchu": 5 if case == "finished" else 6}))
                    cell.observe("abb", robot.model_copy(update={"goShuchu": 1}))
                elif case == "stop":
                    bits[stop_signal] = 0
                elif case == "home":
                    cell.observe("abb", robot.model_copy(update={"goShuchu": 0}))
                elif case == "retry":
                    client.write_allowed = False
                clock.return_value = 102.099
                self.assertEqual(poll(), 102.1)
                self.assertEqual(client.write_vision_bits.call_count, 2)
                self.assertEqual((bits["M10.4"], bits["M10.5"], bits["M10.6"]), (1, 0, 1))
                clock.return_value = 102.1
                poll()
                if case == "new-visit":
                    self.assertEqual((bits["M10.4"], bits["M10.5"], bits["M10.6"]), (0, 1, 0))
                    self.assertEqual(manager.vision_write_status()["state"], "waiting-done")
                    clock.return_value = 102.2
                    self.assertEqual(poll(), 103.1)
                    self.assertEqual(bits["M10.5"], 1)
                    continue
                if case == "stop":
                    self.assertEqual(client.write_vision_bits.call_count, 2)
                    continue
                if case == "retry":
                    self.assertIn("error", manager.vision_write_status())
                    client.write_allowed = True
                    clock.return_value += 1.6
                    cell.observe("abb", robot)
                    poll()
                self.assertEqual(manager.vision_write_status()["state"], "reset")
                client.write_vision_bits.assert_called_with({"M10.4": 0, "M10.5": 0, "M10.6": 0})
                self.assertEqual((bits["M10.4"], bits["M10.5"], bits["M10.6"]), (0, 0, 0))
                poll()
                self.assertEqual(client.write_vision_bits.call_count, 3)

    @patch("server.plc_collector.time.monotonic", return_value=100.0)
    def test_vision_handoff_waits_one_second_and_clears_on_robot_placement(self, clock):
        with TemporaryDirectory() as tmp:
            cell = Workcell(Path(tmp) / "workcell.json")
            manager = PlcCollectorManager(cell, Path(tmp) / "plc.json")
            robot = AbbObservation(running=False, joints=[0] * 6, tcpM=[0, 0, 0], goShuchu=1)

            def report(state):
                cell.observe("abb", robot.model_copy(update={"goShuchu": state}))

            def pcb():
                report(2)
                report(4)
                return cell.vision_target()

            plc = PlcObservation(io={"M0.1": 1, "M10.7": 1, "I0.3": 1, stop_signal: 1}, running=False)
            cell.observe("plc", plc)
            cell.observe("abb", robot)
            cycle, visit = pcb()
            manager.offer_vision_result(cycle, visit, "RO", "ok")
            self.assertEqual(manager.vision_write_status()["state"], "read-only")
            manager.config = manager.config.model_copy(update={"accessMode": "read-write"})
            connection = MagicMock()
            writes = []
            reject = set()
            methods = []

            def response():
                request = json.loads(connection.request.call_args.args[2])
                method = request["method"]
                methods.append(method)
                if method == "write":
                    params = request["params"]
                    writes.append({item["var"]: item["value"] for item in params})
                    result = {"data": [{"var": item["var"], "code": 3004 if item["var"] in reject else 0} for item in params]}
                elif method == "login":
                    result = {"cookie": "test"}
                elif method == "get_permission":
                    result = {"permission": {"write": True}}
                else:
                    result = {"code": 0}
                reply = MagicMock(status=200)
                reply.__enter__.return_value = reply
                reply.read.return_value = json.dumps({"id": request["id"], "result": result}).encode()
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
            sampler = WebPlcSampler(client, MagicMock())
            cleared = {"M10.4": 0, "M10.5": 0, "M10.6": 0}

            def service(sample=plc):
                return manager._service_vision(sampler, sample, manager.config)

            report(5)
            self.assertTrue(cell.status()["liveRunning"])
            service()
            self.assertEqual(writes, [cleared])
            self.assertEqual(cell.robot_events()[0]["source"], "主机")
            self.assertIn("go_shuchu=5", cell.robot_events()[1]["text"])
            report(1)
            cycle, visit = pcb()
            manager.offer_vision_result(cycle, visit, "NG", "ng")
            sample = plc.model_copy(update={"io": {**plc.io, "M10.4": 1, "M10.5": 1}})
            self.assertEqual(service(sample), 101.0)
            self.assertEqual(writes[1:], [{"M10.4": 0}, {"M10.5": 0, "M10.6": 1}])
            self.assertEqual(manager.vision_write_status()["state"], "waiting-done")
            manager.offer_vision_result(cycle, visit, "DUPLICATE", "ok")
            clock.return_value = 100.999
            before_deadline = list(methods)
            self.assertEqual(service(), 101.0)
            self.assertEqual(len(writes), 3)
            self.assertEqual(methods, before_deadline)
            clock.return_value = 101.0
            service()
            self.assertEqual(writes[3:], [{"M10.4": 1}])
            self.assertEqual(manager.vision_write_status()["state"], "sent")
            self.assertEqual(methods[-4:], ["login", "get_permission", "write", "logout"])

            # Placement and return to ready must not shorten the completed pulse.
            report(6)
            report(1)
            self.assertEqual(service(), 102.0)
            self.assertEqual(len(writes), 4)
            clock.return_value = 102.0
            service()
            self.assertEqual(writes[4:], [cleared])

            cycle, visit = pcb()
            manager.offer_vision_result(cycle, visit, "EARLY", "ok")
            service()
            report(5)
            service()
            self.assertEqual(manager.vision_write_status()["state"], "expired")
            report(1)
            clock.return_value = 102.0
            service()
            self.assertEqual(writes[5:], [{"M10.5": 1, "M10.6": 0}, cleared])

            cycle, visit = pcb()
            manager.offer_vision_result(cycle, visit, "FAIL", "ok")
            reject.add("M10.6")
            service()
            self.assertEqual(writes[7:], [{"M10.5": 1, "M10.6": 0}])
            self.assertEqual(manager.vision_write_status()["state"], "failed")

            reject.clear()
            report(5)
            report(1)
            service()
            cycle, visit = pcb()
            manager.offer_vision_result(cycle, visit, "STOP", "ng")
            cell.observe("plc", plc.model_copy(update={"io": {**plc.io, stop_signal: 0}}))
            service()
            self.assertEqual(manager.vision_write_status()["state"], "expired")
            self.assertEqual(writes[8:], [cleared])


if __name__ == "__main__":
    unittest.main()
