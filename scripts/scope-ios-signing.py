#!/usr/bin/env python3
"""Scope manual iOS signing to the App target's Release configuration.

Command-line CODE_SIGN_STYLE / PROVISIONING_PROFILE_SPECIFIER /
CODE_SIGN_IDENTITY propagate to every target in the scheme, including
the Swift Package dependencies (AppAuth, GoogleSignIn,
GTMSessionFetcher, ...), which fail the archive with "does not support
provisioning profiles" (style/specifier) or "conflicting provisioning
settings" (identity). This script injects all three settings into the
App target's Release XCBuildConfiguration only, at CI time, so the
checked-in project stays generic (no profile name in the repo) and the
package targets keep their default automatic signing.

Usage:
    python3 scripts/scope-ios-signing.py --profile-name "Beech App Store"

For a Mac Catalyst archive the same identity is used, but the profile
is a Mac App Store profile, so it is injected as the SDK-conditional
variant instead — the iOS build keeps using the plain specifier:

    python3 scripts/scope-ios-signing.py --mac-profile-name "Beech Mac App Store"

At least one of --profile-name / --mac-profile-name is required; both
may be given together. The profile name is quoted in the project file,
so names with spaces are fine. Idempotent: running it twice leaves the
file unchanged. Exits non-zero with a clear message if the App target,
its Release configuration, or its buildSettings block cannot be found.
"""

import argparse
import re
import sys


def fail(msg):
    print(f"scope-ios-signing: error: {msg}", file=sys.stderr)
    sys.exit(1)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--pbxproj",
        default="ios/App/App.xcodeproj/project.pbxproj",
        help="path to project.pbxproj",
    )
    parser.add_argument(
        "--profile-name",
        default=None,
        help="provisioning profile name (iOS App Store profile)",
    )
    parser.add_argument(
        "--mac-profile-name",
        default=None,
        help="Mac App Store provisioning profile name (Catalyst archive); "
        "injected as PROVISIONING_PROFILE_SPECIFIER[sdk=macosx*]",
    )
    args = parser.parse_args()
    if not args.profile_name and not args.mac_profile_name:
        fail("at least one of --profile-name / --mac-profile-name is required")

    try:
        with open(args.pbxproj) as f:
            text = f.read()
    except OSError as e:
        fail(f"cannot read {args.pbxproj}: {e}")

    # Follow the references instead of hardcoding object IDs: the App
    # target's build configuration list, then its Release configuration.
    m = re.search(
        r"buildConfigurationList = (\w+) /\* Build configuration list "
        r'for PBXNativeTarget "App" \*/',
        text,
    )
    if not m:
        fail('no build configuration list found for PBXNativeTarget "App"')
    config_list_id = m.group(1)

    m = re.search(
        rf"{re.escape(config_list_id)} /\* Build configuration list for "
        r'PBXNativeTarget "App" \*/ = \{.*?buildConfigurations = \((.*?)\);',
        text,
        re.DOTALL,
    )
    if not m:
        fail(f"no XCConfigurationList {config_list_id} found")
    config_ids = re.findall(r"(\w+) /\*", m.group(1))

    release_id = None
    for config_id in config_ids:
        m = re.search(
            rf"{re.escape(config_id)} /\* (?:Debug|Release) \*/ = \{{"
            r".*?^\t\t\tname = (Debug|Release);",
            text,
            re.DOTALL | re.MULTILINE,
        )
        if m and m.group(1) == "Release":
            release_id = config_id
            break
    if not release_id:
        fail('no Release configuration found for PBXNativeTarget "App"')

    # Locate the Release configuration's buildSettings block, matching
    # braces (values use parens for lists, never nested braces).
    header = re.search(
        rf"{re.escape(release_id)} /\* Release \*/ = \{{\n"
        r"\t\t\tisa = XCBuildConfiguration;\n"
        r"(?:\t\t\tbaseConfigurationReference = .*;\n)?"
        r"\t\t\tbuildSettings = \{",
        text,
    )
    if not header:
        fail(f"cannot locate buildSettings for configuration {release_id}")
    start = header.end()
    depth = 1
    i = start
    while i < len(text) and depth > 0:
        if text[i] == "{":
            depth += 1
        elif text[i] == "}":
            depth -= 1
        i += 1
    if depth != 0:
        fail(f"unbalanced braces in buildSettings for {release_id}")
    settings = text[start : i - 1]

    def set_setting(block, key, value):
        pattern = re.compile(
            rf"^(\t+){re.escape(key)} = .*;\n", re.MULTILINE
        )
        line = f"\t\t\t\t{key} = {value};\n"
        new, n = pattern.subn(line, block, count=1)
        if n == 0:
            # Insert after CODE_SIGN_STYLE if present, else at the top.
            anchor = re.search(r"^(\t+)CODE_SIGN_STYLE = .*;\n", block, re.MULTILINE)
            if anchor:
                pos = anchor.end()
                new = block[:pos] + line + block[pos:]
            else:
                new = line + block
        return new

    new_settings = set_setting(settings, "CODE_SIGN_STYLE", "Manual")
    if args.profile_name:
        new_settings = set_setting(
            new_settings, "PROVISIONING_PROFILE_SPECIFIER", f'"{args.profile_name}"'
        )
    if args.mac_profile_name:
        new_settings = set_setting(
            new_settings,
            # Conditional keys must be quoted in a pbxproj ("[", "=" and
            # "*" are not valid in a bare key); Xcode writes them this way.
            '"PROVISIONING_PROFILE_SPECIFIER[sdk=macosx*]"',
            f'"{args.mac_profile_name}"',
        )
    new_settings = set_setting(
        new_settings, "CODE_SIGN_IDENTITY", '"Apple Distribution"'
    )

    new_text = text[:start] + new_settings + text[i - 1 :]

    # Verify: the specifier(s) actually requested are in the App target's
    # Release configuration, exactly once each, and the style is Manual
    # there. The identity is verified inside the Release block too: the
    # checked-in project already has CODE_SIGN_IDENTITY = "iPhone
    # Developer" in the project-level configurations, so a file-wide
    # count would be meaningless for it.
    plain_count = len(
        re.findall(r"PROVISIONING_PROFILE_SPECIFIER = ", new_text)
    )
    mac_count = len(
        re.findall(
            r'"PROVISIONING_PROFILE_SPECIFIER\[sdk=macosx\*\]" = ', new_text
        )
    )
    if plain_count != (1 if args.profile_name else 0):
        fail(
            f"expected {(1 if args.profile_name else 0)} plain "
            f"PROVISIONING_PROFILE_SPECIFIER, found {plain_count}"
        )
    if mac_count != (1 if args.mac_profile_name else 0):
        fail(
            f"expected {(1 if args.mac_profile_name else 0)} "
            f"PROVISIONING_PROFILE_SPECIFIER[sdk=macosx*], found {mac_count}"
        )
    check = re.search(
        rf"{re.escape(release_id)} /\* Release \*/ = \{{.*?buildSettings = \{{"
        r"(.*?)\n\t\t\t\};",
        new_text,
        re.DOTALL,
    )
    if not check or "CODE_SIGN_STYLE = Manual;" not in check.group(1):
        fail("CODE_SIGN_STYLE = Manual not found in App Release settings")
    if args.profile_name and (
        f'PROVISIONING_PROFILE_SPECIFIER = "{args.profile_name}";'
        not in check.group(1)
    ):
        fail("PROVISIONING_PROFILE_SPECIFIER not found in App Release settings")
    if args.mac_profile_name and (
        f'"PROVISIONING_PROFILE_SPECIFIER[sdk=macosx*]" = "{args.mac_profile_name}";'
        not in check.group(1)
    ):
        fail(
            "PROVISIONING_PROFILE_SPECIFIER[sdk=macosx*] not found in App Release settings"
        )
    if 'CODE_SIGN_IDENTITY = "Apple Distribution";' not in check.group(1):
        fail('CODE_SIGN_IDENTITY = "Apple Distribution" not found in App Release settings')
    if check.group(1).count("CODE_SIGN_IDENTITY") != 1:
        fail("expected exactly one CODE_SIGN_IDENTITY in App Release settings")

    if new_text == text:
        print("scope-ios-signing: App Release signing already scoped; no change")
        return

    with open(args.pbxproj, "w") as f:
        f.write(new_text)
    scoped = "CODE_SIGN_STYLE = Manual, CODE_SIGN_IDENTITY = \"Apple Distribution\""
    if args.profile_name:
        scoped += f', PROVISIONING_PROFILE_SPECIFIER = "{args.profile_name}"'
    if args.mac_profile_name:
        scoped += (
            f', "PROVISIONING_PROFILE_SPECIFIER[sdk=macosx*]" = '
            f'"{args.mac_profile_name}"'
        )
    print(
        f"scope-ios-signing: set {scoped} "
        f"in App target Release configuration ({release_id})"
    )


if __name__ == "__main__":
    main()
