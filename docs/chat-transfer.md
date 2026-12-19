# Copy a chat to another Exocortex host

In a terminal on the **source**, with `exocortexd` installed on both machines
and the destination daemon running, use a trusted SSH alias:

```sh
exocortexd chat copy SOURCE_ID whale
```

The command prints the new conversation ID and chat entry count. In the TUI,
use `/ssh whale` and open that conversation. The source is unchanged. This is
a snapshot, not live sync: wait for pending messages and running turns to
finish first if you want them included.

Already made an empty conversation on the destination? Keep its ID, workspace,
settings and instructions instead of creating a new one:

```sh
exocortexd chat copy SOURCE_ID whale --into-empty TARGET_ID
```

Leave that chat idle until the copy finishes. The command refuses to merge
into existing history. If SSH disconnects, check the destination before
retrying. If the import reports **Chat saved** but couldn't reload it, run
`exocortexd chat refresh TARGET_ID` on the destination when idle, **not**
another import.

## What's copied

The stored owner chat, including older messages outside the current model
window, sent replies, quotes, reactions, pasted images and sent media.
The destination can display the history and use it as context on the next
turn. New conversations request the source's title and model settings.

This isn't a daemon backup. It doesn't migrate tools or work logs, provider
checkpoints, credentials, instructions, tasks, subagents, queued messages or
workspace files. Copy any project files you need separately. App conversations
aren't supported.

## Transport

`copy` runs the equivalent of:

```sh
exocortexd chat export SOURCE_ID | ssh -T whale exocortexd chat import
```

Only use trusted installations. The checksum detects corruption, not who
created the archive. The archive is plaintext and can include private chat
and media; keep it out of logs. Both ends process the archive in memory.
The destination uses the daemon to create the chat, commits its history in
one SQLite transaction and requests a refresh of the daemon and open clients.
