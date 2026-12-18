# Stage 14.4: staff page for the AI assistant

**Status 2026-12-18:** built and tested on this computer, with `credentialtrack_test` only. Not committed, not deployed. No AWS and no Bedrock calls. No database change:
migration 0059 already had every function (its checksum is unchanged).

## What it does

New page **AI assistant** (`/org/{slug}/assistant-materials`), in the organization navigation for owners, admins and coordinators.

- **Switch** for the whole organization. **Off** until someone turns it on. Only owners and admins see the button; coordinators see the state. A confirmation dialog comes first.
- **List** of the organization's training materials, 50 per page, with filters _All_, _Not approved_, _Approved_, _Could not be read_ (each with its count).
- **For every material:** approval state, state of the reading (_Waiting to be read_, _Being read_, _Read_, _Could not be read_), the reason for a failure in plain words with advice,
  who approved it and when, and whether the assistant really uses it (not when the material, its program, course or module is archived).
- **Approve:** a dialog with a required tick: "I have checked the file. It contains no patient records, learner details, passwords or other personal or confidential data." (decision A4)
- **Reject:** see "Rejecting" below.
- **Withdraw approval:** the text read from the file is deleted at once.
- **Try again** after a temporary reading problem (interrupted, storage, database, unexpected error). For file problems (no text, password, damaged, too large) the page advises to replace
  the file instead.
- **Open file** uses the existing checked download, so staff can review a file before approving it.

The page never shows text read from a file. It shows only the number of text sections.

## Permissions

| Action                               | Owner | Admin | Coordinator | Assessor | Learner |
| ------------------------------------ | :---: | :---: | :---------: | :------: | :-----: |
| See the page and the list            |  yes  |  yes  |     yes     |    no    |   no    |
| Approve, reject, withdraw, try again |  yes  |  yes  |     yes     |    no    |   no    |
| Turn the assistant on or off         |  yes  |  yes  |     no      |    no    |   no    |

Two new permissions in [permissions.ts](../src/server/authz/permissions.ts): `assistant:review` and `assistant:switch`. Each request is checked three times:

1. The page or action checks the permission on the server (whatever buttons the browser showed).
2. The service asks PostgreSQL for the person's current role in the same transaction, before anything else.
3. The functions of migration 0059 check role and organization once more. Row-level security limits every query to the organization of the session.

## Rejecting

The database has no "rejected" state, and adding one would need a new migration. A material that is not approved is never used, so **Reject** does this:

- If a colleague approved the material in the meantime, the approval is withdrawn.
- Otherwise the decision is recorded in the audit log (`assistant.material_rejected`).

The material then still shows as "Not approved". The page does not show "rejected by … on …". If you want that, it needs a small migration of its own (a column or table, readable by
owners, admins and coordinators). I did not make it without your approval.

## Organization isolation

- The organization always comes from the verified session, never from the browser.
- Every query names the organization itself, **and** row-level security limits it again.
- Another organization's material, an unknown id and an invalid id all get the same answer: "Material not found, or no longer available."

**Two deliberate breaks were not caught at first** (removing the organization filter from the list and from the material lookup). The reason: row-level security on `materials` already
limits every query to the organization in the session, and the service always sets that session to the same organization. So the result was identical with or without the filter in the
code. Row-level security did protect the data on its own. New tests now check each layer by itself:

| Test                                                                               | What it proves                                                                                           |
| ---------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| Row security alone: with the session of A, the materials of B do not exist         | PostgreSQL hides B without any filter in the query                                                       |
| The list filters by the organization itself, even if the session named another one | A simulated fault in the session context (session B, caller A): the code filter still shows nothing of B |
| Every statement about materials names the organization of the caller               | Each of the 6 queries has `"materials"."organization_id" = $n`, with $n = the caller's organization      |

The simulated fault only changes which organization the test's session names. Row-level security itself is not changed.

## Files

| File                                                                                                           | Change                                                              |
| -------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------- |
| [review.ts](../src/server/assistant/review.ts)                                                                 | New: list, approve, reject, withdraw, switch                        |
| [page.tsx](../src/app/org/[slug]/assistant-materials/page.tsx)                                                 | New: the page                                                       |
| [review-view.tsx](../src/app/org/[slug]/assistant-materials/review-view.tsx)                                   | New: what the page shows                                            |
| [actions.ts](../src/app/org/[slug]/assistant-materials/actions.ts)                                             | New: server actions                                                 |
| [format.ts](../src/app/org/[slug]/assistant-materials/format.ts)                                               | New: texts for states and failures                                  |
| [error.tsx](../src/app/org/[slug]/assistant-materials/error.tsx)                                               | New: error page with "Try again"                                    |
| [permissions.ts](../src/server/authz/permissions.ts)                                                           | `assistant:review`, `assistant:switch`                              |
| [org-nav.tsx](../src/components/org-nav.tsx), [org-section-icons.tsx](../src/components/org-section-icons.tsx) | Navigation entry and icon                                           |
| [errors.ts](../src/server/errors.ts)                                                                           | Plain texts for the two rule messages of 0059                       |
| [permissions.test.ts](../tests/authz/permissions.test.ts)                                                      | The two new permissions in the expected matrix                      |
| [assistant-review.test.ts](../tests/db/assistant-review.test.ts)                                               | New: 39 tests on the real test database                             |
| [review-page.test.ts](../tests/assistant/review-page.test.ts)                                                  | New: 26 tests without a database (page, texts, navigation, imports) |

## Faults found during the checks and corrected

| Found by      | Fault                                                                                                                                        | Correction                                  |
| ------------- | -------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------- |
| Code breaks   | Removing the organization filters was not detected (see above)                                                                               | Three new tests                             |
| Browser check | A material archived while the page was open: Approve refused correctly, but the page refreshed, the row disappeared, and the message with it | No refresh after a refusal; new test for it |

## Limits

- **Rejecting** is not shown on the page (see above).
- The page cannot show **why** the assistant is unused for a person (for example, a learner who may not open a material). That is decided per question in 14.5/14.6.
- Turning the assistant on has **no visible effect for members yet**: the question page comes in 14.6.
- **Usage figures** (`app.assistant_usage`) are not on this page yet.
- The browser check used locally made sessions. **Real password sign-in was not tested.**
- A deployment must run migration 0059 **before** the new code, otherwise the page shows its error page.
