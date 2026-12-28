"""RT9, AM6: what two jobs of one team saved at the same time is brought together by the agent, and nothing is lost."""
import shutil
import sqlite3
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

from memory import episodic, merge, notebook, workspace  # noqa: E402
from runtime import mind as mind_mod  # noqa: E402

PA = {"archetype": "personal-assistant"}
TM = {"archetype": "team-member"}


class Merge(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.tmp, ignore_errors=True)
        self.base = self.tmp / "base"

    def copies(self, archetype, before, first, second):
        """A shared start, then two jobs that each saw only that; the second one's copy waits beside the first one's."""
        self.say(archetype, self.base, *before)
        one, two = self.tmp / "one", self.tmp / "two"
        for d, said in ((one, first), (two, second)):
            shutil.copytree(self.base, d)
            self.say(archetype, d, *said)
        shutil.copytree(two, one / merge.MERGE_DIR / "20260101-run-2")
        return one

    def say(self, archetype, where, *turns):
        m = mind_mod.open_mind(archetype, where)
        for payload, text in turns:
            m.remember("user:a", payload, text, f"re {text}", "api", None)
        m.close()

    def texts(self, path, table):
        db = sqlite3.connect(path)
        try:
            return [r[0] for r in db.execute(f"SELECT content FROM {table} WHERE role = 'user' ORDER BY id")]
        finally:
            db.close()

    def test_am6_rt9_both_jobs_conversation_turns_are_there_once_and_can_be_found(self):
        d = self.copies(PA, [({}, "start")], [({}, "from one")], [({}, "from two")])
        m = mind_mod.open_mind(PA, d)
        self.assertEqual(self.texts(d / notebook.NOTEBOOK_FILE, "conversation_turns"), ["start", "from one", "from two"])
        self.assertTrue(episodic.recall_conversation(m.db, "user:a", "two"))
        m.close()
        self.assertFalse((d / merge.MERGE_DIR / "20260101-run-2").exists())

    def test_am6_rt9_task_turns_and_the_newer_state_are_kept(self):
        d = self.copies(TM, [({"task_id": "t"}, "start")], [({"task_id": "t"}, "from one")], [({"task_id": "u"}, "from two")])
        db_file = "workspace_default-project.db"
        for where, value, at in ((d / db_file, "old", "2026-01-01"), (d / merge.MERGE_DIR / "20260101-run-2" / db_file, "new", "2026-01-02")):
            db = sqlite3.connect(where)
            db.execute("INSERT INTO workspace_state VALUES ('default-project', 't', 'k', ?, ?)", (value, at))
            db.commit()
            db.close()
        mind_mod.open_mind(TM, d).close()
        self.assertEqual(self.texts(d / db_file, "workspace_turns"), ["start", "from one", "from two"])
        db = sqlite3.connect(d / db_file)
        self.assertEqual(db.execute("SELECT value FROM workspace_state").fetchall(), [("new",)])
        self.assertEqual({r[0] for r in db.execute("SELECT id FROM workspace_tasks")}, {"t", "u"})
        self.assertTrue(workspace.recall_task_memory(db, "default-project", "two", None))
        db.close()

    def test_am6_a_skills_rows_with_the_same_number_are_both_kept(self):
        d = self.copies(PA, [], [], [])
        for where, note in ((d, "one"), (d / merge.MERGE_DIR / "20260101-run-2", "two")):
            db = sqlite3.connect(where / notebook.NOTEBOOK_FILE)
            db.execute("CREATE TABLE notes (id INTEGER PRIMARY KEY AUTOINCREMENT, note TEXT)")
            db.execute("INSERT INTO notes (note) VALUES (?)", (note,))
            db.commit()
            db.close()
        again = self.tmp / "again"
        shutil.copytree(d / merge.MERGE_DIR, again)
        self.assertEqual(merge.merge_pending(d), 1)
        shutil.copytree(again, d / merge.MERGE_DIR, dirs_exist_ok=True)
        self.assertEqual(merge.merge_pending(d), 1)
        db = sqlite3.connect(d / notebook.NOTEBOOK_FILE)
        self.assertEqual([r[0] for r in db.execute("SELECT note FROM notes ORDER BY id")], ["one", "two"], "twice changes nothing")
        db.close()

    def test_am6_other_files_are_added_and_one_that_differs_is_kept_beside(self):
        d = self.copies(PA, [], [], [])
        copy = d / merge.MERGE_DIR / "20260101-run-2"
        (d / "plan.md").write_text("one")
        (copy / "plan.md").write_text("two")
        (copy / "extra.md").write_text("only two")
        merge.merge_pending(d)
        self.assertEqual((d / "plan.md").read_text(), "one")
        self.assertEqual((d / merge.KEPT_DIR / "20260101-run-2" / "plan.md").read_text(), "two")
        self.assertEqual((d / "extra.md").read_text(), "only two")

    def test_am6_a_copy_that_cannot_be_read_stays_and_the_agent_still_starts(self):
        d = self.copies(PA, [({}, "start")], [], [])
        copy = d / merge.MERGE_DIR / "20260101-run-2"
        (copy / notebook.NOTEBOOK_FILE).write_bytes(b"not a database" * 100)
        mind_mod.open_mind(PA, d).close()
        self.assertTrue(copy.exists())
        self.assertEqual(self.texts(d / notebook.NOTEBOOK_FILE, "conversation_turns"), ["start"])


if __name__ == "__main__":
    unittest.main()
