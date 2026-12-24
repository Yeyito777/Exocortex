# Conversation workspaces

Every conversation has a persistent default working directory derived from its
instance and conversation ID:

- main instance: `config/data/workspaces/<conversation-id>/`
- linked worktree instance:
  `config/data/instances/<instance>/workspaces/<conversation-id>/`

The directory is made when it is first used, usually by the first model/tool
turn, and off the main thread there: a `mkdir` can wait for the disk. An app's
conversation has it by the time its creation is confirmed. Creating a
conversation only moves away what an earlier one left under its ID.

The daemon passes the absolute workspace path through the trusted tool execution
context. Bash (including detached commands and external CLIs), read, write, edit,
patch, glob, grep, BTW sessions, and conversation-owned command wakes therefore
resolve relative paths from the owning conversation's workspace. The daemon never
changes its process-wide cwd per turn, so concurrent conversations remain
isolated. `agent.workingDirectory` remains only as a compatibility cwd for
ownerless daemon operations.

Deleting a conversation first commits its soft deletion, then stops its
active/background work and moves its workspace to
`config/data/.../trash/workspaces/<conversation-id>/`. Undo restores the same
directory and its contents. A conversation copy retains its latest compaction
checkpoint, messages since that boundary, and instruction snapshots; older
transcript history remains only in the original. Without a checkpoint, all
messages are copied. A clone deliberately starts with an empty workspace
instead of silently copying an unbounded directory. An ID remains reserved while
its conversation is recoverable from trash, preventing a later undo from
overwriting an unrelated replacement conversation.

Filesystem and SQLite updates cannot share one transaction, so daemon startup
reconciles crash gaps: any live workspace with no live conversation is moved to
recoverable trash. The inverse restore gap is repaired lazily when the restored
conversation is next used. Undo refuses to attach any colliding live workspace
and preserves the undo entry for a later retry. The legacy JSON backend also
journals multi-file restores so an interrupted operation is completed or rolled
back before conversation state is exposed. Stale live or trashed workspaces from
an interrupted create are preserved under `.orphaned-...` or `.replaced-...`
suffixes before a clean workspace is assigned.

A workspace is a cwd and lifecycle boundary, not a security sandbox. Absolute
paths and symlinks retain the tools' existing safety behavior, and workspace file
contents are not stored in SQLite.
