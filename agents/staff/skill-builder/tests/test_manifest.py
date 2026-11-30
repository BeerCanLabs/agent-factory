"""cartridge.yaml conformance for the skill-builder house staff cartridge."""

from pathlib import Path
import unittest

CARTRIDGE = Path(__file__).resolve().parents[1]


class ManifestTest(unittest.TestCase):
    def test_secrets_are_empty_and_the_only_egress_route_is_models(self):
        text = (CARTRIDGE / "cartridge.yaml").read_text(encoding="utf-8")
        self.assertIn("id: skill-builder\n", text)
        self.assertIn("path: /wake\n", text)
        self.assertIn("requires: []\n", text)
        self.assertIn("routes:\n    - models\n", text)
        self.assertNotIn("hosts:", text)


if __name__ == "__main__":
    unittest.main()
