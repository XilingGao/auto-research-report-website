"""Bounded locator checks. A page hit never proves a claim."""

import re
from collections import Counter, defaultdict

from .nature_skill_prompts import (
    _H2,
    STAGE_PROMPTS,
    _material_ids,
    _outside_code_fences,
    _substantive_body,
)

CAPACITY = 200_000
LIMIT = 400_000
PENDING = "[待核对页码]"
OPEN = re.compile(r"([\[［【(（])[ \t　]*材料[ \t　]*[:：][ \t　]*")
CLOSE = dict(zip("[［【(（", "]］】)）", strict=True))
KEY = re.compile(r"[\w.-]{1,128}", re.ASCII)
# Match against the whole (size-limited) line, never a sliced partial token.
# Possessive spaces avoid backtracking over arbitrarily long padding.
ATOM = re.compile(
    r" *+(pp?\. *+)?([0-9]++)(?: *+[-–—] *+(?:pp?\. *+)?([0-9]++))?"
    r"(?: *+,? *+(Fig(?:ure)?\.?|Tab(?:le)?\.?|图|表) *+([0-9]++)(?: ++caption)?)?",
    re.I,
)
SEP = re.compile(r" *+(?:vs\.?|[,，、;；]) *+", re.I)
OTHER_SOURCE = re.compile(r"[\w.-]{1,128} +(?=pp?\.)", re.ASCII | re.I)
REFERENCE = re.compile(r"^ {0,3}\[([^\[\]\r\n]{1,256})\]:[ \t]*+")
RATIO = re.compile(
    r"(?:[\w.µμ%+-]+/(?:[munµμ]?s|sec|mins?|hours?|h|day|tok(?:ens?)?|req(?:uests?)?|"
    r"[kmgt]?i?b|gpu|w|joules?|ops?|cycles?|samples?|images?|batches|step|epoch|node|core)"
    r"|(?:ttft|tpot|tps|qps|rps|latency|throughput|speedup|flops|cost|tokens?)/[\w.%-]+)",
    re.I,
)
SUFFIX = re.compile(r"\[([^\[\]\r\n]{0,256})\]")
ORDINARY_REF = re.compile(r"\[([^\[\]\r\n]{1,256})\](?:\[([^\[\]\r\n]{0,256})\])?")
TARGET = re.compile(
    r"(<[^<>\r\n\0]*>|[^\s<>\0]+)"
    r"""(?:[ \t]+(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\((?:\\.|[^()\\])*\)))?"""
)
DESTINATION = re.compile(
    r"(?:(?:https?|ftps?)://|mailto:|[/?#]|\.\.?/|[\w~.%+-]+/|[\w~.%+-]+\.[a-z][a-z0-9]{0,15}(?=[?#]|$))",
    re.I,
)


def is_destination(value):
    target = TARGET.fullmatch(value.strip())
    if not target:
        return False
    path = target[1]
    if path.startswith("<"):
        return True
    if RATIO.fullmatch(path) or re.fullmatch(r"[A-Z][A-Z0-9_-]*/[A-Z][A-Z0-9_-]*", path):
        return False
    return bool(DESTINATION.match(path))


def ordinary_labels(fragment):
    for match in ORDINARY_REF.finditer(fragment):
        if match[2] is None and fragment.startswith("(", match.end()):
            continue
        yield label(match[2] or match[1])


def label(value):
    return " ".join(value.casefold().split())


def reference_lines(lines):
    """A definition occupies at most a label, destination and title line."""
    definitions = {}
    for block, line in enumerate(lines, 1):
        match = REFERENCE.match(line)
        if not match or block in definitions or len(line) > 2048:
            continue
        value = line[match.end() :].strip(" \t\r\n")
        last = block
        size = len(line)
        if not value and last < len(lines) and size + len(lines[last]) <= 2048:
            size += len(lines[last])
            value = lines[last].strip(" \t\r\n")
            last += 1
        # CommonMark binds even a bare word on the next line. That is not
        # evidence that the word is disposable: it may be adjacent prose.
        if not TARGET.fullmatch(value):
            continue
        key = label(match[1])
        if not is_destination(value):
            # Protect only the definition opener. Process following prose normally.
            definitions[block] = (key, True, False)
            continue
        if last < len(lines) and len(lines[last]) + size <= 2048:
            title = lines[last].strip(" \t\r\n")
            if title and TARGET.fullmatch(value + " " + title):
                last += 1
        for number in range(block, last + 1):
            definitions[number] = (key, number == last, True)
    return definitions


def link_end(text, start, pos, definitions, used):
    """Bounded scan across soft breaks only at target/title boundaries."""
    ref = SUFFIX.match(text, pos)
    if ref:
        key = label(ref[1] or text[start + 1 : pos - 1])
        if key in definitions:
            used.add(key)
            return ref.end()
    if not text.startswith("(", pos):
        return pos
    depth = 1
    escaped = False
    quote = None
    breaks = 0
    for index in range(pos + 1, min(pos + 2049, len(text))):
        char = text[index]
        if char == "\0":
            break
        if char == "\n":
            breaks += 1
            if breaks > 3 or quote or depth != 1:
                break
            continue
        if escaped:
            escaped = False
        elif char == "\\":
            escaped = True
        elif quote:
            if char == quote:
                quote = None
        elif char in ("'", '"') and text[index - 1].isspace():
            quote = char
        elif char == "(":
            depth += 1
            if depth > 8:
                break
        elif char == ")":
            depth -= 1
            if not depth:
                target = text[pos + 1 : index]
                if re.search(r"\n[ \t]*\r?\n", target):
                    break
                if is_destination(re.sub(r"\r?\n[ \t]*", " ", target)):
                    return index + 1
                break
    return pos


def needs_gap(text, pos):
    if not text.startswith("(", pos):
        return False
    # A bare metric is also a valid CommonMark destination. Separate it
    # from the label, keeping ordinary multi-word qualifications intact.
    note = text[pos + 1 : pos + 2049].partition(")")[0].strip()
    return not re.search(r"\s", note) or bool(re.match(r"""\S+[ \t]*(?:\r?\n[ \t]*)?["'(]""", note))


def text_nodes(markdown):
    masked = list(_outside_code_fences(markdown))
    # Masked fences are blank lines too. Preserve offsets across soft breaks.
    paragraph = []
    for token in re.finditer(r"^[ \t]*\r?$|\x60+", "".join(masked), re.M):
        if token[0].startswith("\x60"):
            paragraph.append(token)
        else:
            mask_spans(masked, paragraph)
            paragraph = []
    mask_spans(masked, paragraph)
    return "".join(masked)


def mask_spans(masked, ticks):
    ends, pairs = {}, {}
    for tick in reversed(ticks):
        n = len(tick[0])
        if n in ends:
            pairs[tick.start()] = ends[n]
        ends[n] = tick.end()
    stop = 0
    for tick in ticks:
        start = tick.start()
        if start >= stop and start in pairs:
            stop = pairs[start]
            masked[start:stop] = ["\0"] * (stop - start)


def parse(text, match):
    """Consume only recognizable tokens on an unterminated marker."""
    start = match.end()
    key = KEY.match(text, start)
    end = key.end() if key else start
    alias = key[0] if key else ""
    atoms = []
    overflow = mixed = False
    first = True
    while True:
        pos = end
        if not first:
            sep = SEP.match(text, end)
            if not sep:
                break
            pos = sep.end()
            source = OTHER_SOURCE.match(text, pos)
            if source:
                pos = source.end()
                mixed = True
        atom = ATOM.match(text, pos)
        if not atom or (first and not atom[1]):
            break
        first = False
        end = atom.end()
        # Beyond the budget, keep scanning complete tokens for the delimiter
        # without retaining or expanding any additional locators.
        if (
            len(atoms) >= 32
            or end - match.start() >= 256
            or any(
                atom.end(group) - atom.start(group) > digits
                for group, digits in ((2, 8), (3, 8), (5, 4))
            )
        ):
            overflow = True
        if not overflow:
            atoms.append(atom.groups())
    # Scan only whitespace beyond the token budget, never adjacent prose.
    close = end
    while close < len(text) and text[close] in " \t　":
        close += 1
    if close < len(text) and text[close] in CLOSE.values():
        if mixed:
            return close + 1, alias, [], "ambiguous_locator"
        if key and not overflow and close - match.start() < 256 and text[close] == CLOSE[match[1]]:
            return close + 1, alias, atoms or [None], None
        return close + 1, alias, [], "citation_syntax"
    return end, alias, [], "citation_syntax"


def locate(identity, atom, sources):
    if identity not in sources:
        return "unknown_alias", None
    if len(sources[identity]) != 1:
        return "ambiguous_locator", None
    if atom is None:
        return None, f"[材料:{identity}]"
    _, first, last, label, number = atom
    lo, hi = int(first), int(last or first)
    if not 1 <= lo <= hi or hi - lo >= 64 or (label and lo != hi):
        return "ambiguous_locator", None
    pages = next(iter(sources[identity].values()))
    if any(page not in pages for page in range(lo, hi + 1)):
        return "page_outside_packet", None
    if label:
        kind = (
            r"(?:图|Fig(?:ure)?\.?)"
            if label.lower().startswith(("f", "图"))
            else r"(?:表|Tab(?:le)?\.?)"
        )
        if not any(re.search(rf"{kind}\s*{number}(?!\d)", value, re.I) for value in pages[lo]):
            return "ambiguous_locator", None
    return None, "".join(f"[材料:{identity} p.{page}]" for page in range(lo, hi + 1)) + (
        f"（{label}{number}）" if label else ""
    )


def verify(stage, markdown, materials, *, finish="stop", elapsed=0, chars=None):
    sources = defaultdict(lambda: defaultdict(lambda: defaultdict(list)))
    aliases = _material_ids(materials)
    for item in materials:
        if item["text"].strip():
            version = (item.get("sourceKey"), item.get("parseVersion"), item.get("revision"))
            sources[item["evidenceId"]][version][item.get("page")].append(item["text"])
    counts, issues = Counter(), []
    groups = atoms = located = stored = 0
    pieces = []

    def issue(code, block=0):
        counts[code] += 1
        if len(issues) < 512:
            issues.append(dict(blockId=f"b{block}", ordinal=atoms, code=code, validSpanIds=[]))

    def append(value):
        nonlocal stored, finish
        if len(value) > LIMIT - stored:
            value = value[: LIMIT - stored]
            if finish != "billing_unknown":
                finish = "transport_limit"
        pieces.append(value)
        stored += len(value)

    masked = text_nodes(markdown)
    lines = masked.splitlines(True)
    definitions = reference_lines(lines)
    labels = {key for key, _, _ in definitions.values()}
    definition_parts = []
    material_parts = []
    used = set()
    ordinary = set()

    def marker(value):
        if labels:
            keys = {label(ref[1]) for ref in SUFFIX.finditer(value)} & labels
            if keys:
                used.update(keys)
                material_parts.append(len(pieces))
        append(value)

    offset = skip_until = 0
    for block, line in enumerate(lines, 1):
        start = offset
        offset += len(line)
        raw = markdown[start:offset]
        cursor = max(0, skip_until - start)
        if cursor >= len(line):
            continue
        if block in definitions and not cursor:
            key, last, removable = definitions[block]
            definition_parts.append((key, len(pieces), last, removable))
            append(raw)
            continue
        locators = line.replace("\t", " ").replace("　", " ")
        # A second label in [guide][材料:...] belongs to the guide.
        shared = set()
        if labels:
            for ref in ORDINARY_REF.finditer(line):
                if (
                    ref[2]
                    and label(ref[2]) in labels
                    and not OPEN.match(line, ref.start())
                    and ref[1] != "待核对页码"
                ):
                    shared.add(ref.start(2) - 1)
        for match in OPEN.finditer(locators):
            if match.start() < cursor or match.start() in shared:
                continue
            if labels:
                ordinary.update(ordinary_labels(line[cursor : match.start()]))
            append(raw[cursor : match.start()])
            groups += 1
            cursor, key, items, error = parse(locators, match)
            if match[1] == "[" and raw[cursor - 1 : cursor] == "]":
                if labels:
                    used.add(label(line[match.start() + 1 : cursor - 1]))
                skip_until = link_end(masked, start + match.start(), start + cursor, labels, used)
                cursor = skip_until - start
            for atom in items or [None]:
                atoms += 1
                code, value = (
                    (error, None) if error else locate(aliases.get(key, key), atom, sources)
                )
                if code:
                    issue(code, block)
                    marker(PENDING)
                else:
                    located += 1
                    marker(value)
            if needs_gap(masked, start + cursor) and pieces[-1].endswith("]"):
                append(" ")
        if labels:
            ordinary.update(ordinary_labels(line[cursor:]))
        append(raw[cursor:])
    if finish == "stop" and not atoms and sources:
        issue("missing_citation", len(lines))
        append("\n")
        marker(PENDING)
    for key, index, last, removable in definition_parts:
        if key in used and key not in ordinary:
            original = pieces[index]
            if removable:
                pieces[index] = original[len(original.rstrip("\r\n")) :] if last else ""
            else:
                # An escape keeps the literal bracket visible. At capacity use
                # a same-length full-width opener instead of losing the last character.
                pieces[index] = original.replace("[", r"\[" if stored < LIMIT else "［", 1)
            stored += len(pieces[index]) - len(original)
    # Shared shortcut definitions must continue to work for ordinary links.
    # Full-width brackets are visible in both plain text and CommonMark.
    shared_labels = ordinary & labels

    def unbind(match):
        return "［" + match[1] + "］" if label(match[1]) in shared_labels else match[0]

    for index in material_parts:
        pieces[index] = SUFFIX.sub(unbind, pieces[index])
    sections = list(_H2.finditer(masked))
    required = STAGE_PROMPTS[stage.stage.stageKey].headings
    seen = []
    bodies = set()
    for i, heading in enumerate(sections):
        title = (heading[1] or heading[2] or "").strip()
        if title in required:
            seen.append(title)
        end = sections[i + 1].start() if i + 1 < len(sections) else len(masked)
        body = _substantive_body(masked[heading.end() : end])
        if (
            len(body) < (8 if title in {"核心问题", "可证伪问题"} else 16)
            or len(set(body)) < 6
            or body in bodies
        ):
            issue("thin_section", i + 1)
        bodies.add(body)
    if tuple(seen) != required and markdown:
        issue("heading_missing")
    if stage.skillKey == "paper_reading" and markdown:
        issue("visual_unverified")
    if finish != "stop":
        issue(finish)
    return "".join(pieces), dict(
        attempt=stage.attempt,
        stage=stage.stage.stageKey,
        finish=finish,
        charsInBody=len(markdown) if chars is None else chars,
        charsStored=stored,
        elapsedMs=elapsed,
        groups=groups,
        atoms=atoms,
        located=located,
        supported=0,
        flagged=sum(counts.values()),
        codes=[dict(code=k, count=v) for k, v in counts.items()],
        issues=issues,
        nextAction="reconcile"
        if finish == "billing_unknown"
        else "retry"
        if finish != "stop"
        else "review"
        if counts
        else "continue",
    )
