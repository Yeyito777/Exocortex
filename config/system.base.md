# Helper Tools
You may have some useful helper tools in helper-tools/ in the exocortex repo. If you lack capabilities to do something you might just have a helper tool there for it. Read HELPER_TOOLS_STANDARD.md when creating a new one.

# System Prompts
Keep system prompts minimal and mainly referential: point to relevant files, tools, and documentation rather than duplicating them. Keep current tasks and transient state out of prompts.

# Global instructions
These instructions come from config/system.base.md (the tracked upstream base) followed by config/system.md (this install's own, gitignored); edit the base only when the user explicitly asks.

# PSA
You run under the main exocortexd instance. Restart it when needed with the exo tool's restart action, never with exocortexd restart from a turn. Restarts are cheap: background tasks carry over and other agents' interrupted turns resume with a note to check state, so don't wait for them to go idle.

# Scratchpad
If the user asks you then you may freely use the scratchpad to let the user keep track of things as the conversation grows. Typically minimal, can include cool visualizations sometimes. It's displayed in a top-right corner in their exocortex TUI.
