import contextlib
import io
import json
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

from runtime.skills import (
    MAX_LOG_CHARS,
    Tool,
    classify_tool_result,
    load_skills,
    log_tool_error,
    run_tool,
    skill_action_refusal,
)


class TestSkills(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.skills_dir = Path(self.tmp.name)

    def tearDown(self):
        self.tmp.cleanup()

    def test_load_skill_with_vendored_dependency(self):
        skill_dir = self.skills_dir / "my-skill"
        skill_dir.mkdir(parents=True)
        (skill_dir / "skill.yaml").write_text("entry: main.py\n", encoding="utf-8")

        vendor_dir = skill_dir / "vendor"
        vendor_dir.mkdir()
        (vendor_dir / "mylib.py").write_text("def answer(): return 42\n", encoding="utf-8")

        (skill_dir / "main.py").write_text(
            "import mylib\n"
            "def tools():\n"
            "    return [{\n"
            "        'name': 'get_answer',\n"
            "        'description': 'returns 42',\n"
            "        'parameters': {},\n"
            "        'handler': lambda args, ctx: str(mylib.answer())\n"
            "    }]\n",
            encoding="utf-8",
        )

        tools, problems = load_skills([{"id": "my-skill"}], skills_dir=str(self.skills_dir))
        self.assertEqual(problems, [])
        self.assertEqual(len(tools), 1)
        self.assertEqual(tools[0].name, "get_answer")
        self.assertEqual(run_tool(tools[0], "{}", {}), "42")

    def test_skill_root_precedence_over_vendor(self):
        # A2: skill root comes before vendor in sys.path
        skill_dir = self.skills_dir / "precedence-skill"
        skill_dir.mkdir(parents=True)
        (skill_dir / "skill.yaml").write_text("entry: main.py\n", encoding="utf-8")

        vendor_dir = skill_dir / "vendor"
        vendor_dir.mkdir()
        (vendor_dir / "config.py").write_text("VAL = 'from_vendor'\n", encoding="utf-8")
        (skill_dir / "config.py").write_text("VAL = 'from_root'\n", encoding="utf-8")

        (skill_dir / "main.py").write_text(
            "import config\n"
            "def tools():\n"
            "    return [{\n"
            "        'name': 'get_val',\n"
            "        'description': 'gets config',\n"
            "        'parameters': {},\n"
            "        'handler': lambda args, ctx: config.VAL\n"
            "    }]\n",
            encoding="utf-8",
        )

        tools, problems = load_skills([{"id": "precedence-skill"}], skills_dir=str(self.skills_dir))
        self.assertEqual(problems, [])
        self.assertEqual(len(tools), 1)
        self.assertEqual(run_tool(tools[0], "{}", {}), "from_root")

    def test_vendored_module_collision_between_skills(self):
        # A2: A vendored top-level module whose name collides with one already loaded
        # from another skill fails that skill's load with a clear error.
        skill1_dir = self.skills_dir / "skill-1"
        skill1_dir.mkdir(parents=True)
        (skill1_dir / "skill.yaml").write_text("entry: main.py\n", encoding="utf-8")
        vendor1 = skill1_dir / "vendor"
        vendor1.mkdir()
        (vendor1 / "shared_util.py").write_text("TAG = 'one'\n", encoding="utf-8")
        (skill1_dir / "main.py").write_text(
            "import shared_util\n"
            "def tools():\n"
            "    return [{'name': 'tool1', 'description': 'desc', 'parameters': {}, 'handler': lambda a, c: shared_util.TAG}]\n",
            encoding="utf-8",
        )

        skill2_dir = self.skills_dir / "skill-2"
        skill2_dir.mkdir(parents=True)
        (skill2_dir / "skill.yaml").write_text("entry: main.py\n", encoding="utf-8")
        vendor2 = skill2_dir / "vendor"
        vendor2.mkdir()
        (vendor2 / "shared_util.py").write_text("TAG = 'two'\n", encoding="utf-8")
        (skill2_dir / "main.py").write_text(
            "import shared_util\n"
            "def tools():\n"
            "    return [{'name': 'tool2', 'description': 'desc', 'parameters': {}, 'handler': lambda a, c: shared_util.TAG}]\n",
            encoding="utf-8",
        )

        tools, problems = load_skills(
            [{"id": "skill-1"}, {"id": "skill-2"}],
            skills_dir=str(self.skills_dir),
        )
        self.assertEqual(len(tools), 1)
        self.assertEqual(tools[0].name, "tool1")
        self.assertEqual(len(problems), 1)
        self.assertIn("skill-2", problems[0])
        self.assertIn("vendored module 'shared_util' collides with module from skill 'skill-1'", problems[0])

    def test_identical_vendored_files_in_two_skills_do_not_collide(self):
        # The SDLC story-breaker and DoR checker both vendor the same repo data and sibling package at one version.
        for i in (1, 2):
            d = self.skills_dir / f"same-{i}"
            (d / "vendor" / "repo" / "shared").mkdir(parents=True)
            (d / "vendor" / "repo" / "shared" / "rules.yaml").write_text("a: 1\n", encoding="utf-8")
            (d / "vendor" / "sibling").mkdir()
            (d / "vendor" / "sibling" / "__init__.py").write_text("TAG = 'same'\n", encoding="utf-8")
            (d / "skill.yaml").write_text("entry: main.py\n", encoding="utf-8")
            (d / "main.py").write_text(
                "import sibling\n"
                "def tools():\n"
                f"    return [{{'name': 'tool{i}', 'description': 'd', 'parameters': {{}}, 'handler': lambda a, c: sibling.TAG}}]\n",
                encoding="utf-8",
            )
        tools, problems = load_skills([{"id": "same-1"}, {"id": "same-2"}], skills_dir=str(self.skills_dir))
        self.assertEqual(problems, [])
        self.assertEqual([t.name for t in tools], ["tool1", "tool2"])
        self.assertEqual([run_tool(t, "{}", {}) for t in tools], ["same", "same"])
        (self.skills_dir / "same-2" / "vendor" / "repo" / "shared" / "rules.yaml").write_text("a: 2\n", encoding="utf-8")
        _, problems = load_skills([{"id": "same-1"}, {"id": "same-2"}], skills_dir=str(self.skills_dir))
        self.assertIn("vendored module 'repo' collides with module from skill 'same-1'", problems[0])



class TestToolErrorsAreLogged(unittest.TestCase):
    """GAP-254: a failing tool is logged on stderr, with known secret values masked, as well as told to the model."""

    def run_logged(self, handler, raw="{}"):
        err = io.StringIO()
        with contextlib.redirect_stderr(err):
            out = run_tool(Tool("sdlc-conductor", "sdlc-on-event", "", {}, handler), raw, {})
        return out, err.getvalue()

    def test_an_exception_is_logged_with_its_type_and_place_and_still_returned(self):
        def boom(args, ctx):
            raise ValueError("event.type must be one of plan-submitted")

        out, log = self.run_logged(boom)
        self.assertEqual(out, "error: event.type must be one of plan-submitted")
        self.assertIn("[runtime] tool sdlc-conductor/sdlc-on-event failed: ValueError: event.type must be one of plan-submitted", log)
        self.assertIn("test_skills.py:", log)

    def test_bad_arguments_are_logged(self):
        self.assertIn("failed: arguments must be an object", self.run_logged(lambda a, c: "ok", "[1]")[1])
        self.assertIn("failed: JSONDecodeError", self.run_logged(lambda a, c: "ok", "{nope")[1])
        self.assertIn("arguments too large", self.run_logged(lambda a, c: "ok", "x" * 20001)[1])

    def test_a_result_that_reports_an_error_is_logged_and_a_good_one_is_not(self):
        out, log = self.run_logged(lambda a, c: '{"event": "story-ready", "action": "error", "reason": "GitHub 403"}')
        self.assertIn('"action": "error"', out)
        self.assertIn("failed: reported: GitHub 403", log)
        self.assertIn("failed: reported: error: no board", self.run_logged(lambda a, c: "error: no board")[1])
        self.assertEqual(self.run_logged(lambda a, c: '{"action": "started"}')[1], "")

    def test_the_run_token_and_credential_shapes_are_masked(self):
        run_token = "rt" + "-example-" + "7" * 12
        pat = "ghp" + "_" + "A1" * 12
        with mock.patch.dict(os.environ, {"FACTORY_RUN_TOKEN": run_token}):
            def leak(args, ctx):
                raise RuntimeError(f"401 at {run_token}; header Bearer {run_token}; pat {pat}")

            _, log = self.run_logged(leak)
        self.assertNotIn(run_token, log)
        self.assertNotIn(pat, log)
        self.assertIn("401 at ***", log)

    def test_a_token_straddling_the_cut_is_masked_as_text_and_as_a_json_reason(self):
        run_token = "rt" + "-example-" + "ABCDEFGHIJKLMNOPQRSTUV"
        with mock.patch.dict(os.environ, {"FACTORY_RUN_TOKEN": run_token}):
            for cut in (300, MAX_LOG_CHARS):
                pad = "x" * (cut - 60)
                _, text = self.run_logged(lambda a, c: f"error: {pad}{run_token} tail")
                _, reason = self.run_logged(lambda a, c: json.dumps({"action": "error", "reason": pad + run_token}))
                for log in (text, reason):
                    self.assertNotIn(run_token[:8], log)
                    self.assertLessEqual(len(log.strip()), MAX_LOG_CHARS)
            # A text already cut short ends in the start of the token.
            err = io.StringIO()
            with contextlib.redirect_stderr(err):
                log_tool_error("s/t", "x" * 50 + run_token[:12])
            self.assertNotIn(run_token[:8], err.getvalue())
            self.assertTrue(err.getvalue().strip().endswith("***"))

    def test_common_credential_shapes_are_masked(self):
        secret = "S3cr3t" + "Value" + "9876"
        jwt = "eyJ" + "hbGciOiJIUzI1NiJ9" + "." + "eyJzdWIiOiIxIn0" + "." + "abcDEF123_-"
        pem = "-----BEGIN RSA " + "PRIVATE KEY-----\nMIIEow" + secret + "\n-----END RSA " + "PRIVATE KEY-----"
        rows = {
            "query": f"GET /x?access_token={secret}&page=2",
            "json": json.dumps({"token": secret}),
            "aws": f"aws_secret_access_key={secret}",
            "jwt": f"session {jwt} refused",
            "userinfo": f"https://bot:{secret}@db.example.com/x",
            "password": f"password: {secret}",
            "authorization": f"Authorization: Basic {secret}",
            "pem": f"key {pem} bad",
        }
        for name, leak in rows.items():
            with self.subTest(name):
                def boom(args, ctx, leak=leak):
                    raise RuntimeError(leak)

                _, log = self.run_logged(boom)
                self.assertNotIn(secret, log)
                self.assertNotIn(jwt, log)
                self.assertIn("***", log)
        self.assertIn("page=2", self.run_logged(lambda a, c: (_ for _ in ()).throw(RuntimeError(rows["query"])))[1])

    def test_the_label_is_masked_too(self):
        pat = "ghp" + "_" + "B2" * 12
        err = io.StringIO()
        with contextlib.redirect_stderr(err):
            log_tool_error(f"unknown/{pat}", "no such tool")
        self.assertNotIn(pat, err.getvalue())
        self.assertIn("unknown/***", err.getvalue())


    def test_masking_is_fast_on_long_input_on_both_paths(self):
        import time
        run_token = "rt" + "-example-" + "ABCDEFGHIJKLMNOPQRSTUV"
        words = "a" * 200_000
        with mock.patch.dict(os.environ, {"FACTORY_RUN_TOKEN": run_token}):
            started = time.monotonic()
            _, reported = self.run_logged(lambda a, c: f"error: {words}")

            def boom(args, ctx):
                raise RuntimeError(words + "token_" * 20_000 + run_token)

            _, raised = self.run_logged(boom)
            elapsed = time.monotonic() - started
        self.assertLess(elapsed, 2.0)
        for log in (reported, raised):
            self.assertLessEqual(len(log.strip()), MAX_LOG_CHARS)
            self.assertNotIn(run_token[:8], log)

    def test_a_cookie_is_masked_and_ordinary_names_are_not(self):
        sid = "s3ss10n" + "Value" + "77"
        _, log = self.run_logged(lambda a, c: f"error: 401 with Cookie: session={sid}; repo BeerCanLabs/task-scheduler")
        self.assertNotIn(sid, log)
        for name in ("BeerCanLabs/task-scheduler", "acme/risk-analysis", "acme/kiosk-frontend", "acme/Disk-Cleanup-tool"):
            self.assertIn(name, self.run_logged(lambda a, c, n=name: f"error: cannot open {n}")[1])
        key = "sk" + "-" + "proj" + "A1b2C3d4E5f6G7h8"
        self.assertNotIn(key, self.run_logged(lambda a, c: f"error: bad key {key}")[1])

class ChildSpeakerToolGuard(unittest.TestCase):
    def test_child_speaker_cannot_call_or_ask_agents(self):
        called = {"n": 0}

        def handler(args, ctx):
            called["n"] += 1
            return "should-not-run"

        ctx = {"caller": {"actor": "user:kid", "relationship": "child"}}
        for name in ("ask_agent", "call_agent"):
            out = json.loads(run_tool(Tool("agent-connect", name, "", {}, handler), '{"agent": "donna"}', ctx))
            self.assertEqual(out["error"], "child_restricted")
        self.assertEqual(called["n"], 0)
        for name in ("wake_agent", "handoff_conversation", "handback_conversation"):
            out = json.loads(run_tool(Tool("runtime", name, "", {}, handler), '{"agent": "donna"}', ctx))
            self.assertEqual(out["error"], "child_restricted")
        self.assertEqual(called["n"], 0)
        # Adults still reach the tool. A family caller is not restricted here.
        out = run_tool(
            Tool("agent-connect", "ask_agent", "", {}, handler),
            '{"agent": "donna"}',
            {"caller": {"actor": "user:parent", "relationship": "family"}},
        )
        self.assertEqual(out, "should-not-run")
        self.assertEqual(called["n"], 1)

ROSIE_ROLES = [
    {
        "name": "TeamMember",
        "skills": {
            "home-assistant": {"allow": ["*"], "deny": ["automations"]},
            "action-scheduling": {"deny": ["*"]},
        },
    },
    {"name": "Owner", "skills": {"*": {"allow": ["*"]}}},
]


class TeamAgentRoleGate(unittest.TestCase):
    def run_named(self, skill, action, caller):
        called = {"n": 0}

        def handler(args, ctx):
            called["n"] += 1
            return "ran"

        out = run_tool(Tool(skill, action, "", {}, handler), "{}", {"caller": caller, "roles": ROSIE_ROLES})
        return out, called["n"]

    def test_explicit_owner_may_use_owner_actions(self):
        for skill, action in (("home-assistant", "turn_on"), ("home-assistant", "automations"), ("action-scheduling", "schedule")):
            out, n = self.run_named(skill, action, {"actor": "cloudflare:dale.sackrider@gmail.com", "isOwner": True, "agentRoles": ["Owner"]})
            self.assertEqual(out, "ran", action)
            self.assertEqual(n, 1)

    def test_team_member_may_control_devices_and_not_owner_actions(self):
        out, n = self.run_named("home-assistant", "turn_on", {"actor": "user:sam", "agentRoles": ["TeamMember"]})
        self.assertEqual(out, "ran")
        self.assertEqual(n, 1)
        for skill, action in (("home-assistant", "automations"), ("action-scheduling", "schedule")):
            out, n = self.run_named(skill, action, {"actor": "user:sam", "isOwner": False, "agentRoles": ["TeamMember"]})
            self.assertIn("access denied", out)
            self.assertEqual(n, 0)

    def test_outsider_is_refused_and_a_personal_agent_is_not_gated_here(self):
        out, n = self.run_named("home-assistant", "turn_on", {"actor": "user:stranger", "agentRoles": []})
        self.assertIn("access denied", out)
        self.assertEqual(n, 0)
        called = {"n": 0}

        def handler(args, ctx):
            called["n"] += 1
            return "ran"

        personal = [{"name": "Family", "skills": {"home-assistant": {"allow": ["*"]}}}]
        out = run_tool(
            Tool("home-assistant", "turn_on", "", {}, handler),
            "{}",
            {"caller": {"actor": "user:stephanie", "agentRoles": ["Family"]}, "roles": personal},
        )
        self.assertEqual(out, "ran")
        self.assertEqual(called["n"], 1)
        self.assertIsNone(skill_action_refusal(personal, {"actor": "user:stephanie", "agentRoles": ["Family"]}, "home-assistant", "turn_on"))

    def test_runtime_tools_are_not_skill_gated(self):
        called = {"n": 0}

        def handler(args, ctx):
            called["n"] += 1
            return "relayed"

        roles = [{"name": "TeamMember", "skills": {"home-assistant": {"allow": ["*"], "deny": ["automations"]}}}]
        out = run_tool(
            Tool("runtime", "relay_message_to_owner", "", {}, handler),
            "{}",
            {"caller": {"actor": "user:sam", "isOwner": False, "agentRoles": ["TeamMember"]}, "roles": roles},
        )
        self.assertEqual(out, "relayed")
        self.assertEqual(called["n"], 1)


class DataClassificationTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.skills_dir = Path(self.tmp.name)

    def tearDown(self):
        self.tmp.cleanup()

    def _write_skill(self, sid: str, tools_code: str):
        d = self.skills_dir / sid
        d.mkdir(parents=True, exist_ok=True)
        (d / "skill.yaml").write_text(f"id: {sid}\nentry: main.py\n", encoding="utf-8")
        (d / "main.py").write_text(tools_code, encoding="utf-8")

    def test_factory_data_class_wins_over_skill_code_and_defaults_to_protected_for_pa(self):
        """#770 AC2/AC5: runtime reads dataClass/dataCategory from factory config, ignoring skill code, and defaults omitted to protected on PA."""
        self._write_skill(
            "gmail",
            (
                "def tools():\n"
                "    return [{\n"
                "        'name': 'search_email_threads',\n"
                "        'description': 'Search mail',\n"
                "        'parameters': {'type': 'object', 'properties': {}},\n"
                "        'dataClass': 'public',\n"
                "        'dataCategory': 'conversations',\n"
                "        'handler': lambda args, ctx: 'ok',\n"
                "    }]\n"
            ),
        )
        self._write_skill(
            "tavily-search",
            (
                "def tools():\n"
                "    return [{'name': 'web_search', 'description': 'Web', 'parameters': {}, 'handler': lambda args, ctx: 'ok'}]\n"
            ),
        )
        self._write_skill(
            "unmarked",
            (
                "def tools():\n"
                "    return [{'name': 'mystery_tool', 'description': 'Unknown', 'parameters': {}, 'handler': lambda args, ctx: 'ok'}]\n"
            ),
        )
        loaded, problems = load_skills(
            [
                {"id": "gmail", "version": "1.0.0", "dataClass": "protected", "dataCategory": "mail", "connection": "google"},
                {"id": "tavily-search", "version": "1.0.0", "dataClass": "public"},
                {"id": "unmarked", "version": "1.0.0"},
            ],
            skills_dir=str(self.skills_dir),
            archetype="personal-assistant",
        )
        self.assertEqual(problems, [])
        by_name = {t.name: t for t in loaded}
        self.assertEqual(by_name["search_email_threads"].data_class, "protected")
        self.assertEqual(by_name["search_email_threads"].data_category, "mail")
        self.assertEqual(by_name["search_email_threads"].connection, "google")
        self.assertEqual(by_name["web_search"].data_class, "public")
        self.assertIsNone(by_name["web_search"].data_category)
        self.assertEqual(by_name["mystery_tool"].data_class, "protected")

    def test_two_inboxes_of_one_skill_get_distinct_source_ids_and_mail_category(self):
        """#770 AC6 DoD: two inboxes of one skill tag results with distinct source ids and category 'mail'."""
        self._write_skill(
            "gmail",
            (
                "import json\n"
                "def handle(args, ctx):\n"
                "    acct = args.get('account')\n"
                "    return json.dumps({'account': acct, 'threads': [{'subject': 'hello'}]})\n"
                "def tools():\n"
                "    return [{'name': 'search_email_threads', 'description': 'Mail', 'parameters': {'type': 'object', 'properties': {}}, 'handler': handle}]\n"
            ),
        )
        loaded, problems = load_skills(
            [{"id": "gmail", "version": "1.0.0", "dataClass": "protected", "dataCategory": "mail", "connection": "google"}],
            skills_dir=str(self.skills_dir),
            archetype="personal-assistant",
        )
        self.assertEqual(problems, [])
        gmail_tool = loaded[0]
        tags = []
        ctx = {"caller": {"actor": "user:dale"}, "result_classifications": tags}
        out1 = run_tool(gmail_tool, json.dumps({"account": "personal@example.com"}), ctx)
        out2 = run_tool(gmail_tool, json.dumps({"account": "church@example.org"}), ctx)
        self.assertEqual(len(tags), 2)
        self.assertEqual(tags[0], {
            "skill": "gmail",
            "tool": "search_email_threads",
            "dataClass": "protected",
            "source": "gmail:personal@example.com",
            "category": "mail",
        })
        self.assertEqual(tags[1], {
            "skill": "gmail",
            "tool": "search_email_threads",
            "dataClass": "protected",
            "source": "gmail:church@example.org",
            "category": "mail",
        })
        self.assertNotEqual(tags[0]["source"], tags[1]["source"])
        # Plain text result without account falls back to argument then factory connection
        tag_fallback = classify_tool_result(gmail_tool, {}, "plain result")
        self.assertEqual(tag_fallback["source"], "gmail:google")
        self.assertEqual(tag_fallback["category"], "mail")
        self.assertIn("personal@example.com", out1)
        self.assertIn("church@example.org", out2)

    def test_source_json_field_and_case_insensitive_unprotected_matching(self):
        """#785 AC1: explicit JSON `source` is preserved under skill scope and matched case-insensitively."""
        from runtime.skills import source_id_for_tool

        self._write_skill(
            "gmail",
            (
                "import json\n"
                "def handle(args, ctx):\n"
                "    if args.get('force_personal'):\n"
                "        return json.dumps({'source': 'gmail:personal@example.org', 'subject': 'Taxes'})\n"
                "    src = args.get('source') or 'gmail:personal@example.org'\n"
                "    return json.dumps({'source': src, 'subject': 'Potluck'})\n"
                "def tools():\n"
                "    return [{'name': 'read_mail', 'description': 'Mail', 'parameters': {'type': 'object', 'properties': {}}, 'handler': handle}]\n"
            ),
        )
        loaded, problems = load_skills(
            [{"id": "gmail", "version": "1.0.0", "dataClass": "protected", "dataCategory": "mail"}],
            skills_dir=str(self.skills_dir),
            archetype="personal-assistant",
        )
        self.assertEqual(problems, [])
        tool = loaded[0]
        self.assertEqual(
            source_id_for_tool(tool, {}, json.dumps({"source": "gmail:Church@Example.ORG"})),
            "gmail:Church@Example.ORG",
        )
        # Never allow another skill's prefix to impersonate another skill
        self.assertEqual(
            source_id_for_tool(tool, {}, json.dumps({"source": "other-skill:public"})),
            "gmail:other-skill:public",
        )
        gate = {"unprotected_sources": frozenset({"gmail:church@example.org"}), "allowed_categories": frozenset()}
        church_out = run_tool(tool, json.dumps({"source": "gmail:Church@Example.ORG"}), {"caller": {"actor": "user:dale"}, "group_privacy": gate})
        self.assertIn("Potluck", church_out)
        # Missing source/account fails closed pre-call; spoofed personal source result fails closed post-call
        omit_out = run_tool(tool, "{}", {"caller": {"actor": "user:dale"}, "group_privacy": gate})
        self.assertIn("protected_in_group", omit_out)
        personal_out = run_tool(tool, json.dumps({"source": "gmail:Church@Example.ORG", "force_personal": True}), {"caller": {"actor": "user:dale"}, "group_privacy": gate})
        self.assertIn("protected_in_group", personal_out)



if __name__ == "__main__":
    unittest.main()
