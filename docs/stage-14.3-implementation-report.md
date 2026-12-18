# Stage 14.3: reading approved files and deleting old log rows

**Status 2026-12-18:** built and tested on this computer, with `credentialtrack_test` only. Not committed, not deployed. No AWS and no Bedrock calls. No change to the database: migration 0059 already had
every function.

## How it works

1. A run first deletes question log rows older than 90 days, 5,000 at a time, until none is left. After at most 60 seconds it goes on with the files.
2. It takes one approved material from the list in PostgreSQL. Two readers never get the same one.
3. It checks kind and size **before** loading the file, then loads it from the area of published files.
4. A thread of its own reads the text and cuts it into pieces with page or slide numbers.
5. PostgreSQL saves the pieces only if the approval still stands and the reader still holds the job.

| Part                                                         | Job                                                                     |
| ------------------------------------------------------------ | ----------------------------------------------------------------------- |
| [extract.ts](../src/server/assistant/extract.ts)             | Text of PDF, Word and PowerPoint                                        |
| [pieces.ts](../src/server/assistant/pieces.ts)               | Cuts the text; hides email addresses, Medicare numbers, keys, passwords |
| [isolated.ts](../src/server/assistant/isolated.ts)           | The thread, with limits for time and memory                             |
| [material-file.ts](../src/server/assistant/material-file.ts) | Checks and loads the file                                               |
| [reader.ts](../src/server/assistant/reader.ts)               | The run: deletion, files, results                                       |
| [assistant-reader.ts](../src/lambda/assistant-reader.ts)     | Lambda source, not deployed                                             |
| [run.mts](../scripts/assistant/run.mts)                      | Local command `npm run assistant:reader`                                |

## Limits

| What                      | Limit                                 |
| ------------------------- | ------------------------------------- |
| File                      | 25 MB                                 |
| Pages or slides           | 1,000                                 |
| Text                      | 2,000,000 characters and 2,000 pieces |
| Unpacked Office file      | 20 MB for one part, 60 MB together    |
| Time for one file         | 2 minutes                             |
| Extra memory for one file | about 1,000 MB                        |

A file above a limit ends as "too large". It is never cut off silently.

## How each problem ends

| Problem                                                 | Result                                             |
| ------------------------------------------------------- | -------------------------------------------------- |
| Damaged, another kind than stated, macros, changed size | Failed: `broken_file`                              |
| Password                                                | Failed: `encrypted`                                |
| No text, for example a scan                             | Failed: `no_text`                                  |
| Too large, too slow, too much memory                    | Failed: `too_large`                                |
| File missing or storage away                            | Tried 3 times, then failed: `storage_unavailable`  |
| Reader crashed                                          | Taken over after 10 minutes; after 3 tries `stale` |
| Approval taken back while reading                       | Nothing is saved                                   |

A failed material can be approved again. One bad file never stops the others.

## Faults found and corrected in the earlier part

1. The time limit worked only between two pages. One prepared page ran 12 seconds with a limit of 5. Now the thread is ended at any moment.
2. A small PDF could use about 900 MB of memory. Now there is a limit.
3. A Word file that states a wrong size was cut off silently (178 of 105,000 characters). Now it fails.
4. The copy made for the PDF library was not a real copy for some kinds of memory.
5. A text that could not be saved ended the whole run. Now only this material fails.
6. Old log rows: one batch per run. Now repeated until none is left.

## Tests

| Check                                        | Passed | Failed | Skipped |
| -------------------------------------------- | ------ | ------ | ------- |
| Full suite (186 files)                       | 3,711  | 0      | 0       |
| Reader with the real test database and files | 10     | 0      | 0       |
| Other assistant tests on the test database   | 27     | 0      | 0       |

All 18 protections that were removed from the code on purpose are noticed by a test. Type check, lint (2 older warnings), formatting and the production build (4 workers) pass.

## Limits that remain

- Scans and pictures are not read. There is no text recognition.
- Hidden text (for example white letters) in a file is read like other text.
- Hiding personal details uses patterns. It does not find names. The confirmation of the person who approves stays the main protection.
- A prepared file can still crash the whole reader before the limits act. Then the material is tried 3 times and fails.
- **Nothing runs by itself yet.** Until the schedule exists (14.7), old log rows are deleted only when somebody starts the command.
- The local command is meant for the development database, which does not have migration 0059 yet. There it would stop with an error.
