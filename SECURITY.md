# Security and privacy

Use a dedicated, single-user Slack app. Restrict scopes in Slack and tool
access in your client. Slack user credentials can read everything their grant
allows, including private conversations when enabled. The public Executor app requests
approval for every write. Preview the exact destination and text. Treat files,
URLs, names and message bodies as untrusted input.

## Standalone stdio

Previews run locally without a token. Only an explicit `--read-config` path
enables Slack reads. Use a dedicated read-only user token in a private file
outside the checkout. The stdio process reads it once at startup. It sends
the token only to Slack for account verification, history and thread reads,
and refuses redirects. It never connects to the watch service.

Anyone using the client can read messages and attachment metadata in the
listed conversations without a separate prompt. The client and its model
provider may retain results. The allowlist limits this adapter only. Anyone
with access to the file can use all of the token's grants directly. To stop
access, quit the process, remove the file and revoke the token in Slack.

## Local trust

The intake process listens only on IPv4 loopback and checks the bearer token,
Host and browser headers. It checks team and user headers against its config.
These headers are consistency checks. **The bearer token grants control of
all configured watches.** A direct caller with it can bypass Executor
approvals. Only run on a trusted host. Another process can occupy the port
when the service is stopped. Never proxy the endpoint.

Keep the config directory at mode 0700 and its files at 0600. Config contains
the Slack app token, intake token and T3 URLs in plaintext. Protect backups.
The listener checks the app, team and user authorization on incoming events.
Slack may deliver only a subset of authorizations on a shared installation.
Use a dedicated app installed just for the intended user.

## Data flow

Slack sends message events to the listener for the scopes and subscriptions
you chose. Only matching events are queued. The SQLite queue holds watch
settings, IDs, timestamps, retry state and, if explicitly enabled, message
text and sender. An acknowledgment, exhaustion or a reply reservation clears
the queued body. Watch deletion or expiry removes its rows. Cleanup runs
only while the service runs. A delivery already in flight cannot be recalled.

T3 webhooks send metadata to `relay.t3.codes`, including the Slack channel,
timestamps and event identifiers. Anyone matching the route's sender filter
can trigger a wake. Restrict `senders` to trusted IDs. With both text options
enabled, T3 also gets the sender and up to 9,000 UTF-16 code units of text.
T3 can log the full body even if your prompt omits fields. The thread, client
and model provider may retain their own copies. Removing a watch cannot
erase those copies. When enabled, `onCompletion` reads the destination
task's deliveries and matching runs in T3's local SQLite database. It proves
run completion only. Use manual acknowledgment for external side effects.

## Optional recovery

The public listener reads no history by default. Setting `recoveryToken` in
the same protected config enables history reads on connection and once per
minute. Use a dedicated user token for the configured workspace and user,
with only the history scopes needed for the chosen conversations. This
adds a user credential outside Executor. Keep it out of logs and backups,
and revoke it separately on removal. Recovery verifies the user and team
before reading and refuses redirects.

Recovery reads at most four pages per target per pass and rotates through
up to ten threads alongside subscribed channels. It remembers each
target's latest timestamp in memory after every page has been read and
the matching events have been committed. Interrupted scans resume from
their cursor. A restart or an earlier subscription can reread history,
with the queue deduplicating matches. Recovery can see nonmatching
messages in those conversations. Only matches are queued, subject to the
same sender and text controls as live events. Slack rate limits, missing
history access and unavailable older pages can leave gaps. Check history
manually before assuming a conversation was quiet.

## Rotation and removal

1. Delete watches and disable their T3 webhook tasks. Remove the local
   watch account from Executor, then stop the listener.
2. Replace the local token in the private config and reconnect the account
   after restart. Revoke leaked Slack tokens in Slack, and rotate affected
   webhook tasks in T3. Recheck routes before enabling delivery.
3. For uninstall, remove the Executor app and revoke Slack grants. After
   stopping the listener, remove `~/.config/slack-mcp` including the database
   and config when you no longer need them. Handle backups separately.

## Private reports

Use GitHub's **Security → Report a vulnerability** on this repository.
Include a version and redacted description. Keep tokens, real identifiers,
webhook URLs, database files and message content out of reports and issues.
