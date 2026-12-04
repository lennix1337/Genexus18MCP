import hashlib
import json
import re
import unittest
from pathlib import Path


ROOT = Path(__file__).resolve().parents[2]
CONFIG = ROOT / "config"
MANIFESTS = sorted(CONFIG.glob("events-*-audit.json"))
U11_MANIFEST = CONFIG / "events-u11-wwp16.1-audit.json"
# The U16 proof (2026-10-14) predates the sanitized result kept in the repository; later proofs ship theirs.
U16_MANIFEST = CONFIG / "events-u16-wwp16.2-audit.json"
# The same WorkWithPlus 16.2.0.8386 on every other audited GeneXus 18 U16 SDK build: a bundle (and a manifest) of its own each.
U16_189158_MANIFEST = CONFIG / "events-u16-wwp16.2-189158-audit.json"
U16_189513_MANIFEST = CONFIG / "events-u16-wwp16.2-189513-audit.json"
U16_189552_MANIFEST = CONFIG / "events-u16-wwp16.2-189552-audit.json"
U16_189647_MANIFEST = CONFIG / "events-u16-wwp16.2-189647-audit.json"
# The same SDK build 189647 with the later WorkWithPlus release 16.2.1.8463: a bundle (and a manifest) of its own.
U16_189647_WWP1621_MANIFEST = CONFIG / "events-u16-wwp16.2.1-189647-audit.json"
# And with the WorkWithPlus release 16.2.2.8473, which replaced 16.2.1.8463 on that build: again a bundle (and a manifest) of its own.
U16_189647_WWP1622_MANIFEST = CONFIG / "events-u16-wwp16.2.2-189647-audit.json"
# Every audited U16 build, oldest first, with the manifest that audits it.
U16_BUILD_MANIFESTS = {
    "189158": U16_189158_MANIFEST,
    "189513": U16_189513_MANIFEST,
    "189552": U16_189552_MANIFEST,
    "189595": U16_MANIFEST,
    "189647": U16_189647_MANIFEST,
}
U16_PROVEN_MANIFESTS = [
    U16_189158_MANIFEST,
    U16_189513_MANIFEST,
    U16_189552_MANIFEST,
    U16_189647_MANIFEST,
    U16_189647_WWP1621_MANIFEST,
    U16_189647_WWP1622_MANIFEST,
]
SDK_CORE = "Artech.Architecture.Common"
SHA256 = re.compile(r"^[0-9a-f]{64}$")
CRITICAL = (
    "Artech.Architecture.Common",
    "Artech.Genexus.Common",
    "Artech.Udm.Framework",
    "Artech.Common.Properties",
    "Artech.Packages.Patterns",
    "DVelop.Patterns.WorkWithPlus",
    "DVelop.Extensions.WWPPackagesCommon",
    "DVelop.Extensions.UserControls",
    "DVelop.Extensions.WWPPackages",
)


def _load(path):
    return json.loads(path.read_text(encoding="utf-8"))


def _proof_path(manifest):
    # events-<bundle>-audit.json cites docs/evidence/events-<bundle>-native-proof.json.
    return ROOT / "docs" / "evidence" / manifest.name.replace("-audit.json", "-native-proof.json")


def _verified_manifests():
    return [
        manifest
        for manifest in MANIFESTS
        if manifest != U16_MANIFEST and _load(manifest)["nativeVerification"]["status"] == "verified"
    ]


def _includes_workwithplus(data):
    return "DVelop.Patterns.WorkWithPlus" in data["criticalAssemblies"]


def _expected_critical(data):
    # A bundle audited without WorkWithPlus has the five SDK assemblies only.
    return CRITICAL if _includes_workwithplus(data) else tuple(name for name in CRITICAL if name.startswith("Artech."))


class EventsAuditManifestTests(unittest.TestCase):
    """The Events save audit manifests are read by the Worker (EventsBundleAudits).

    EventsBundleAuditTests checks them against a Worker built with a GeneXus SDK; these checks need neither, so the
    lane that always runs keeps the manifests and the native proof they cite well formed.
    """

    def test_the_repository_ships_the_nine_audited_bundles(self):
        self.assertEqual(
            [
                "events-u10-audit.json",
                "events-u11-wwp16.1-audit.json",
                "events-u16-wwp16.2-189158-audit.json",
                "events-u16-wwp16.2-189513-audit.json",
                "events-u16-wwp16.2-189552-audit.json",
                "events-u16-wwp16.2-189647-audit.json",
                "events-u16-wwp16.2-audit.json",
                "events-u16-wwp16.2.1-189647-audit.json",
                "events-u16-wwp16.2.2-189647-audit.json",
            ],
            [manifest.name for manifest in MANIFESTS],
        )

    def test_the_sdk_core_names_one_bundle_among_those_that_carry_the_same_workwithplus(self):
        # One WorkWithPlus release is installed on every SDK build (the five U16 builds carry the same bytes), so the
        # Worker tells such bundles apart by the exact bytes of the SDK core: no two manifests that carry the same
        # WorkWithPlus may share it. One SDK build may be audited with more than one WorkWithPlus release; the Artech
        # critical assemblies of a bundle then belong to the bundles of that SDK build alone, never to another build.
        pairs = {}
        owners = {}
        for manifest in MANIFESTS:
            data = _load(manifest)
            hashes = {entry["name"]: entry["sha256"] for entry in data["assemblies"] if entry["name"] in data["criticalAssemblies"]}
            key = (hashes.get("DVelop.Patterns.WorkWithPlus"), hashes[SDK_CORE])
            self.assertNotIn(key, pairs, f"{manifest.name} shares its WorkWithPlus and SDK core with {pairs.get(key)}")
            pairs[key] = manifest.name
            for name, sha in hashes.items():
                owners.setdefault(sha, []).append((manifest.name, name, hashes[SDK_CORE]))
        for sha, users in owners.items():
            if len(users) > 1:
                with self.subTest(sha256=sha[:12]):
                    if all(name.startswith("DVelop.") for _, name, _ in users):
                        continue
                    self.assertTrue(all(not name.startswith("DVelop.") for _, name, _ in users), users)
                    self.assertEqual(1, len({core for _, _, core in users}), users)

    def test_the_u16_manifests_name_their_build_and_share_the_workwithplus_release_they_audited(self):
        manifests = {build: _load(path) for build, path in U16_BUILD_MANIFESTS.items()}
        for build, data in manifests.items():
            with self.subTest(build=build):
                entries = {entry["name"]: entry for entry in data["assemblies"]}
                core_build = entries[SDK_CORE]["productVersion"].split("+")[0]
                wwp = entries["DVelop.Patterns.WorkWithPlus"]["productVersion"]
                self.assertEqual(f"{core_build}+wwp{wwp}", data["bundleId"])
                self.assertEqual(f"18.0.16.{build}+wwp16.2.0.8386", data["bundleId"])
        hashes = {build: {e["name"]: e["sha256"] for e in data["assemblies"]} for build, data in manifests.items()}
        builds = list(manifests)
        for first in builds:
            for second in builds:
                if first == second:
                    continue
                with self.subTest(first=first, second=second):
                    shared = {name for name in manifests[first]["criticalAssemblies"] if hashes[first][name] == hashes[second][name]}
                    self.assertEqual(
                        {"DVelop.Patterns.WorkWithPlus", "DVelop.Extensions.WWPPackagesCommon", "DVelop.Extensions.UserControls", "DVelop.Extensions.WWPPackages"},
                        shared,
                    )
                    self.assertEqual(manifests[first]["criticalAssemblies"], manifests[second]["criticalAssemblies"])

    def test_the_later_workwithplus_release_on_build_189647_replaces_exactly_the_files_of_that_package(self):
        self._assert_replaces_exactly_the_workwithplus_package(U16_189647_MANIFEST, U16_189647_WWP1621_MANIFEST, "16.2.0.8386", "16.2.1.8463")

    def test_the_workwithplus_release_that_replaced_16_2_1_on_build_189647_replaces_exactly_the_files_of_that_package(self):
        # Against the release it replaced and against the first one audited on that build: the three bundles are one SDK build.
        self._assert_replaces_exactly_the_workwithplus_package(U16_189647_WWP1621_MANIFEST, U16_189647_WWP1622_MANIFEST, "16.2.1.8463", "16.2.2.8473")
        self._assert_replaces_exactly_the_workwithplus_package(U16_189647_MANIFEST, U16_189647_WWP1622_MANIFEST, "16.2.0.8386", "16.2.2.8473")

    def _assert_replaces_exactly_the_workwithplus_package(self, earlier_manifest, later_manifest, earlier_release, later_release):
        earlier = _load(earlier_manifest)
        later = _load(later_manifest)
        self.assertEqual(f"18.0.16.189647+wwp{earlier_release}", earlier["bundleId"])
        self.assertEqual(f"18.0.16.189647+wwp{later_release}", later["bundleId"])
        self.assertEqual(earlier["criticalAssemblies"], later["criticalAssemblies"])
        first = {entry["relativePath"].lower(): entry for entry in earlier["assemblies"]}
        second = {entry["relativePath"].lower(): entry for entry in later["assemblies"]}
        self.assertEqual(set(first), set(second))
        changed = sorted(path for path in first if first[path]["sha256"] != second[path]["sha256"])
        # Only the files of the WorkWithPlus package change (its four assemblies and their culture satellites): the SDK is the same build.
        self.assertEqual(8, len(changed), changed)
        for path in changed:
            with self.subTest(path=path):
                self.assertTrue(second[path]["name"].startswith("DVelop."))
                self.assertEqual(earlier_release, first[path]["productVersion"])
                self.assertEqual(later_release, second[path]["productVersion"])
        by_name = {entry["name"]: entry for entry in later["assemblies"]}
        entries = {entry["name"]: entry for entry in earlier["assemblies"]}
        for name in later["criticalAssemblies"]:
            with self.subTest(critical=name):
                same = by_name[name]["sha256"] == entries[name]["sha256"]
                self.assertEqual(not name.startswith("DVelop."), same)
        self.assertEqual(
            {key: value for key, value in earlier.items() if key not in ("bundleId", "assemblies", "nativeVerification", "runtimeInspection")},
            {key: value for key, value in later.items() if key not in ("bundleId", "assemblies", "nativeVerification", "runtimeInspection")},
        )

    def test_bundle_ids_are_distinct_and_name_the_workwithplus_release_when_the_bundle_has_it(self):
        ids = [_load(manifest)["bundleId"] for manifest in MANIFESTS]
        self.assertEqual(len(ids), len(set(ids)))
        for manifest in MANIFESTS:
            data = _load(manifest)
            with self.subTest(manifest=manifest.name):
                if _includes_workwithplus(data):
                    self.assertRegex(data["bundleId"], r"^18\.0\.\d+\.\d+\+wwp\d+(\.\d+)+$")
                else:
                    self.assertRegex(data["bundleId"], r"^18\.0\.\d+\.\d+$")
                    self.assertFalse(any(entry["name"].startswith("DVelop.") for entry in data["assemblies"]))

    def test_each_manifest_lists_its_files_once_with_a_hash_and_a_path_inside_the_installation(self):
        for manifest in MANIFESTS:
            data = _load(manifest)
            with self.subTest(manifest=manifest.name):
                paths = [entry["relativePath"].lower() for entry in data["assemblies"]]
                self.assertEqual(len(paths), len(set(paths)), "a relative path is listed twice")
                for entry in data["assemblies"]:
                    self.assertRegex(entry["sha256"], SHA256, entry["name"])
                    path = entry["relativePath"]
                    self.assertFalse(
                        path.startswith(("/", "\\")) or ":" in path or ".." in path.replace("\\", "/").split("/"),
                        path,
                    )
                expected = _expected_critical(data)
                self.assertCountEqual(expected, data["criticalAssemblies"])
                names = [entry["name"] for entry in data["assemblies"]]
                for critical in expected:
                    self.assertEqual(1, names.count(critical), critical)

    def test_the_u10_u11_and_six_u16_bundle_manifests_are_verified_by_a_sanitized_result(self):
        # Build 189595 predates the sanitized results kept in the repository; every later U16 bundle ships a proof of its own.
        self.assertEqual([CONFIG / "events-u10-audit.json", U11_MANIFEST] + U16_PROVEN_MANIFESTS, _verified_manifests())

    def test_each_verified_proof_digest_is_the_sha256_of_the_sanitized_result_kept_in_the_repository(self):
        verified = _verified_manifests()
        self.assertIn(U11_MANIFEST, verified)
        for manifest in U16_PROVEN_MANIFESTS:
            self.assertIn(manifest, verified)
        digests = [_load(manifest)["nativeVerification"]["proofEvidenceSha256"] for manifest in verified]
        self.assertEqual(len(digests), len(set(digests)), "two manifests cite the same proof")
        for manifest in verified:
            with self.subTest(manifest=manifest.name):
                raw = _proof_path(manifest).read_bytes()
                # The repository checks text files out with LF line endings (.gitattributes), so that is the form the digest covers.
                self.assertNotIn(b"\r", raw)
                self.assertEqual(hashlib.sha256(raw).hexdigest(), _load(manifest)["nativeVerification"]["proofEvidenceSha256"])

    def test_each_sanitized_verified_result_has_no_failed_check(self):
        for manifest in _verified_manifests():
            result = json.loads(_proof_path(manifest).read_text(encoding="utf-8"))
            self.assertTrue(result["sets"], manifest.name)
            for name, group in result["sets"].items():
                with self.subTest(manifest=manifest.name, set=name):
                    self.assertEqual(len(group["checks"]), group["total"])
                    self.assertEqual(0, group["failed"])
                    self.assertTrue(all(check["ok"] is True for check in group["checks"]))


if __name__ == "__main__":
    unittest.main()
