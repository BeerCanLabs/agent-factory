"""Which recent turns go into the prompt (RT5): the same ones for several turns in a row, so a provider can reuse them.

A window that slides on every turn changes the first history message every turn, and everything after it has to be read
again. This one moves its start only in steps of `TRIM_BLOCK` turns. It never shows fewer turns than a sliding window
with the same limits would: it starts at the same turn or a few earlier.
"""

TRIM_BLOCK = 10
# The turns kept so the start stays put may go past the character limit by at most this share of it.
SLACK = 0.5


def block_of(max_messages: int) -> int:
    """The step for this limit: 10, or half of a limit under 20."""
    return max(1, min(TRIM_BLOCK, max_messages // 2))


def fetch_limit(max_messages: int) -> int:
    """How many of the newest turns `first_shown` may need to look at."""
    return max_messages + block_of(max_messages) - 1


def first_shown(total: int, newest_first: list[int], max_messages: int, max_chars: int) -> int:
    """The position (0 is the oldest turn of the conversation) of the first turn to show.

    `newest_first` holds the length of each recent turn, newest first, at least `fetch_limit` of them when they exist.
    """
    if total <= 0 or max_messages <= 0:
        return total
    size = 0
    shown = 0
    for length in newest_first[:max_messages]:
        if shown and size + length > max_chars:
            break
        size += length
        shown += 1
    sliding = total - shown
    start = sliding - sliding % block_of(max_messages)
    extra = newest_first[shown : total - start]
    if len(extra) < sliding - start or size + sum(extra) > max_chars * (1 + SLACK):
        return sliding
    return start
