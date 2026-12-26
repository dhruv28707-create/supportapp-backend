## Codebase Intelligence

- Prefer GitNexus MCP for codebase exploration.
- Use query to locate relevant functionality.
- Use context to understand dependencies.
- Use impact before modifying shared functions.
- Check index freshness when necessary.
- Fall back to targeted searches when required.

## Token Efficiency

- Avoid unnecessary repository-wide scans.
- Avoid repeatedly reading unchanged files.
- Read only relevant code sections.
- Reuse established conversation context.
- Avoid excessive terminal output.
- Avoid unnecessary explanations.
- Do not inspect generated directories unless needed.
- Never sacrifice correctness for token savings.

## Development Rules

- Identify root causes before implementing fixes.
- Preserve existing working functionality.
- Avoid unrelated modifications.
- Verify frontend and backend compatibility.
- Run relevant tests after modifications.
- Never expose credentials or secrets.

## Reporting

Keep completion reports concise:
- Root cause
- Files modified
- Changes implemented
- Verification results
- Remaining issues
