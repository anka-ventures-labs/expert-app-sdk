# Integrating an expert app with Atum

The specialist turn endpoint accepts an authenticated Atum turn and streams
its answer. The Bot API delivers messages to a private bot chat. A specialist
pairwise subject, a Bot API person ID and an app account ID have separate
scopes. Resolve each incoming identity through its own verified binding.
Both adapters can call the app's existing turn executor after admission.

## Discover the app’s pages and actions

Do this before writing an adapter and again when the app changes navigation.
A working chat can still leave the app's most useful features undiscoverable.

1. Walk the real app as a guest and as a linked user. Inspect its navigation,
   router, search, chat welcome screen, quick replies, message buttons and
   common tasks. Trace each button to its handler and final destination.
   Check feature flags, mobile differences and the empty and error states.
2. Record one row per user task. Include the source file or screen, existing
   label and icon, route or prompt, required account state, side effects,
   commerce exposure, proposed Atum placement and a verification step.
   Record a reason for every item held back. Check the current host contract
   before committing to a placement.
3. Prioritize destinations people return to and actions they use while
   composing a message. Reuse the app's language, translations, icons and
   handlers. Keep a short, ordered list. Avoid repeating the current chat,
   app settings that Atum already provides, or every link in the site menu.

| Existing behavior | Atum placement | Example to verify |
| --- | --- | --- |
| A page people revisit | Side panel, `panel_menu` | The library opens to the signed-in reader and Back returns to the panel. |
| A frequent task during chat | Composer + menu, `composer_actions` | Find a product opens the search page. A shared panel entry uses the same ID, label, icon and path. |
| A prompt for a new conversation | Static `starter_chips` with a reply or reviewed route | Tapping a prompt sends its localized text once. The starter disappears when the conversation starts. |
| An action that depends on current chat state | Bot API `setChatChips` | A newer revision replaces the old choices. Clear them when the task ends. |
| A choice tied to one answer | Inline reply button | The labeled link under that answer opens its intended destination. |

The current profile allows **up to four starters**. Rank the prompts by
usefulness. Move navigation tasks to the panel or + menu and record where
each remaining intent went. Never submit an oversized list or silently
discard the overflow. Do not send a message merely because a page opened.
Keep purchases, destructive actions and account changes behind the app's
existing confirmation and authorization flows.

### Declare and prove the selection

Keep the source declaration and route mapping in the app repository. Submit
them through the host's registration process. Atum owns the approved version,
permissions and rendering. The SDK cannot grant access by adding a label.
Never add app-name checks, private page URLs or custom app styles to a host
client. Declare artwork separately through the app's look pack.

- For each page, match its stable ID, localized labels, supported icon,
  app-local path and placements. Include the ID in the version's session
  launch declaration when required by the client. Verify that the signed
  route opens the intended page rather than always redirecting to chat.
- Check the whole iOS journey, including detail pages, links, navigation
  and error recovery. Use an approved commerce-free reader when needed.
  Leave an unreviewed route out of the iOS projection. See
  [Panel launches and reader routes](#panel-launches-and-reader-routes).
- Test the projected desktop and phone manifests against the app's actual
  routes. Exercise guest, linked, disconnected, expired and denied access,
  loading, empty, partial and failed reads. Verify localization, order,
  default-page behavior, keyboard and touch access, Back and reopen.
  Check a fresh chat, an existing chat and replacement by dynamic chips.
- Report what was declared, what the host approved and what was opened
  successfully on each client. Keep the previous registration and its
  rollback procedure available through rollout.

## Private bot messages

Authenticate webhook deliveries, deduplicate updates, and claim work under the
current bot binding. Persist the answer before sending. Use the Atum adapter's
Bot API entry point for delivery, renewed typing and revisioned composer chips.
Recheck the binding owner and consent after waiting on typing or chips and
immediately before dispatch. Serialize unlink or account switches with the
host's outstanding claims. After a disconnect, recover the saved reply and
delivery record. An accepted bot message establishes provider acceptance.
Keep the specialist turn receipt in its own store or key namespace.

## Panel launches and reader routes

Redeem the launch code server-side. Verify the signed launch's issuer, audience,
app, version, expiry, subject and declared route before establishing a session.
For a Bot API panel launch, also verify the bot identity, current binding
revision and platform launch authorization. Select destinations through the
app's registered route table. Use `readAtumStartParam(location.hash)` from the
Bot API entry point to read an optional opaque navigation hint. Map recognized
values to local destinations and check ownership of each resource when loading it.

An app offering commerce-free readers can register a dedicated route and URL
tree per reader. For example, register `workspace-reader` at
`/reader/workspace` and keep detail, onboarding, back and legal navigation
inside approved destinations. Render the reader restrictions on direct visits
too. Preserve the restriction across a verified reader session and enforce it
on server-side checkout and purchase handlers. The host owns its catalog and
the list of approved destinations.

## Native intake and account-link changes

For a registration declaring `atum.app-intake-direct/1`, serve the provider
form at `/api/atum/native-intake/v1`. Verify the scoped intake bearer with
Atum on each GET and POST. Match the app version, registered origin, unexpired
session and current link. Localize the app-defined fields and version their
schema. Return the current form with HTTP 409 when a submission uses an old
revision. Recheck the grant immediately before committing and fence the local
write against the verified installation, pairwise subject and link epoch.
Attest completion to Atum after the save, with a receipt for that binding.
Keep answers in the app. Recover a lost completion response by looking up the
saved profile under a fresh verified grant.

Maintain separate controls for issuing new account-link claims and consuming
authenticated lifecycle callbacks. A registration cutover can pause issuance
before reserving claims and continue processing existing redemptions, unlink
events and reconciliation. These flows use the host's authorization, durable
storage and registration settings.
