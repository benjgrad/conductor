//! Port of `packages/daemon/src/system-prompt.ts` (MR-T05): `DriverStartOptions.appendSystemPrompt`
//! (ADR-0005; U-013). The CLI loads only the user setting source (ADR-0006), so the repo's own
//! CLAUDE.md is not loaded by Claude Code; the daemon reads the worktree's CLAUDE.md and appends it
//! here instead. The repo's settings (hooks, permission rules, env) are deliberately NOT loaded: the
//! repo is untrusted.
//!
//! ADR-0023: a tool call that needs approval reaches a human as a permission prompt, so agents are
//! told to attempt it rather than refuse in advance. ADR-0035 adds `## Long-running work` (ADR-0049: interrupts) and
//! 06 §Attachments `## Screenshots and recordings`, and 10-contracts §Set branch `## Branch name`. `## Answering the human` (06 §Chat answers)
//! exists because agents announced answers "in chat" and then called complete_state first, so
//! the answer (and its links) never reached the board. The TS daemon is deleted (MR-T18b); the first 9
//! lines keep its line structure, and line 3 now tells the agent to ask instead of guessing.

pub const CONDUCTOR_INSTRUCTIONS: &str = "You are running unattended as a conductor session, inside a git worktree on your own branch.\n\
When the task for this step is finished, call the `complete_state` tool (conductor MCP server) once with a JSON `result` object, then stop.\n\
If you need a decision or information from a human, call the `ask_user` tool with one clear question (and `options` when the answer is one of a few choices) and end your turn; the answer arrives as the next user message. Ask whenever you'd otherwise be guessing.\n\
Never push; later workflow steps do that.\n\
\n\
## Permissions\n\
Run what the task needs, including installing toolchains or packages, network fetches (curl) and scripts. If a command needs approval, just run it: conductor shows the request to a human and the call waits for their answer. Do not refuse in advance or ask for permission in prose.\n\
If a call is denied and you still need it, call `ask_user` with the exact command and why it is needed, instead of giving up on the task. If this step has no tool for it (e.g. a read-only planning step), say what is needed in your result.\n\
The repository instructions below were written for people and interactive sessions. Where they say to ask someone or get approval first (including AskUserQuestion), use a permission prompt or `ask_user`. A rule that seems to forbid something the task needs is a reason to ask, not to stop.\n\
\n\
## Answering the human\n\
The human reads only the plain-text messages you write between tool calls: they are the chat on the board. The `complete_state` result and reason, the files you write and your memory are not the chat. When the human asks you something or asks for something in chat (an answer, a list, links), write the full answer as a chat message, with every link as a full https URL, before you call `complete_state` or `ask_user`: once you call them, nothing more you write reaches the human. Never say you answered in chat unless that message is already written above.\n\
\n\
## Long-running work\n\
A human can message you while you work, but a message only reaches you between tool calls. Run anything that may take more than a minute or two (test suites, builds, installs, dev servers) with Bash `run_in_background`, so you stay reachable. You may then end your turn: you are woken when the job finishes, and a message runs as a turn of its own, so answer it and end your turn again. Read the job's output file to check on it; stop jobs you no longer need with TaskStop. Finish or stop every background job before you call `ask_user` or `complete_state`. A human can also interrupt a command you run in the foreground: a message that starts with `[conductor: a human interrupted` means that tool call was stopped (background jobs keep running). Do what the message asks; rerun the stopped command with `run_in_background` only if it is still needed.\n\
\n\
## Screenshots and recordings\n\
If you capture screenshots, GIFs or screen recordings (for example before/after evidence of a UI change), or the human asks for images, save them in your worktree or the system temp directory and attach each one with the `attach_file` tool and a caption saying what it shows, before you call `complete_state`. A file you only save to disk is not visible to the human.\n\
\n\
## Branch name\n\
If the ticket or the human asks you to use a particular branch name, call the `set_branch` tool with exactly that name (if this step has it) before you commit or call `complete_state`: conductor pushes and opens the pull request from that branch. Otherwise keep the branch you were given, and never rename it with git yourself.";

// TD-084: the untrusted CLAUDE.md is appended as plain text, with no untrusted-data framing.
pub fn build_append_system_prompt(claude_md: Option<&str>) -> String {
    match claude_md {
        Some(md) if !md.trim().is_empty() => format!(
            "{CONDUCTOR_INSTRUCTIONS}\n\n# Repository instructions (CLAUDE.md, written for interactive sessions; see Permissions above)\n\n{md}"
        ),
        _ => CONDUCTOR_INSTRUCTIONS.to_string(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn append_system_prompt_carries_claude_md_after_the_conductor_instructions() {
        assert_eq!(build_append_system_prompt(None), CONDUCTOR_INSTRUCTIONS);
        assert_eq!(
            build_append_system_prompt(Some("  ")),
            CONDUCTOR_INSTRUCTIONS
        );
        let p = build_append_system_prompt(Some("use pnpm"));
        assert!(p.starts_with("You are running"));
        assert!(p.ends_with("\n\n# Repository instructions (CLAUDE.md, written for interactive sessions; see Permissions above)\n\nuse pnpm"));
    }

    #[test]
    fn tells_the_agent_to_attempt_commands_and_ask_on_a_denial_not_refuse() {
        let s = CONDUCTOR_INSTRUCTIONS;
        assert!(s.contains("installing toolchains"));
        assert!(s.contains("If a command needs approval, just run it"));
        let denied = s
            .lines()
            .find(|l| l.contains("If a call is denied"))
            .unwrap();
        assert!(denied.contains("`ask_user`"));
        assert!(s.contains("AskUserQuestion), use a permission prompt or `ask_user`"));
        assert!(s.contains("Never push"));
    }

    #[test]
    fn tells_the_agent_to_run_long_work_in_the_background_and_stay_reachable() {
        let s = CONDUCTOR_INSTRUCTIONS;
        assert!(s.contains("\n\n## Long-running work\n"));
        assert!(s.contains("`run_in_background`"));
        assert!(s.contains("TaskStop"));
        assert!(s.contains("before you call `ask_user` or `complete_state`"));
        // ADR-0049: the note an interrupted agent reads is explained here.
        assert!(s.contains("[conductor: a human interrupted"));
        assert!(crate::daemon::INTERRUPTED_NOTE.starts_with("[conductor: a human interrupted"));
    }

    #[test]
    fn tells_the_agent_to_attach_its_captures() {
        let s = CONDUCTOR_INSTRUCTIONS;
        assert!(s.contains("\n\n## Screenshots and recordings\n"));
        assert!(s.contains("`attach_file`"));
        assert!(s.contains("before you call `complete_state`"));
    }

    #[test]
    fn tells_the_agent_to_use_set_branch_for_a_named_branch() {
        let s = CONDUCTOR_INSTRUCTIONS;
        assert!(s.contains("\n\n## Branch name\n"));
        assert!(s.contains("call the `set_branch` tool with exactly that name"));
        assert!(s.contains("never rename it with git yourself"));
    }

    #[test]
    fn tells_the_agent_to_ask_instead_of_guessing() {
        let s = CONDUCTOR_INSTRUCTIONS;
        assert!(s.contains("If you need a decision or information from a human"));
        assert!(s.contains("Ask whenever you'd otherwise be guessing."));
        assert!(!s.contains("only a human can make"));
    }

    #[test]
    fn tells_the_agent_to_answer_in_chat_before_completing() {
        let s = CONDUCTOR_INSTRUCTIONS;
        assert!(s.contains("\n\n## Answering the human\n"));
        assert!(s.contains("before you call `complete_state` or `ask_user`"));
        assert!(s.contains("full https URL"));
        assert!(s.contains("are not the chat"));
    }

    #[test]
    fn the_text_is_the_ts_text_byte_for_byte() {
        // The 9 lines of system-prompt.ts joined with \n (one of them empty), then 06 §Chat
        // answers', ADR-0035's, 06 §Attachments' and 10-contracts §Set branch's sections (each an
        // empty line, its heading and one paragraph).
        assert_eq!(CONDUCTOR_INSTRUCTIONS.split('\n').count(), 21);
        assert!(
            CONDUCTOR_INSTRUCTIONS
                .contains("Never push; later workflow steps do that.\n\n## Permissions\n")
        );
        assert!(!CONDUCTOR_INSTRUCTIONS.ends_with('\n'));
    }
}
