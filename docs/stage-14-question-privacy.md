# Privacy screening of questions (Stage 14, decision A4)

**Status 2026-12-17:** built and tested without a database, a network or real AI. Not in use yet: the page for questions comes in 14.6.

> [!IMPORTANT]
> **Correction:** an earlier version of this page said that the original question is never sent. That was wrong. A question that passed was sent with its own words, only spaces and quotation
> marks were cleaned. This is changed now: the model gets a **new** sentence.

## What happens to a question

| Step                  | What                                                                                                                                                             |
| --------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1. Patterns           | Refuses signs of patients, persons, one particular person ("the resident who ..."), own health, dates, ages, numbers, passwords, keys, customers, news and plans |
| 2. Form               | At most 300 characters, 40 words, 2 sentences. Every sentence must **ask** something. No links, code, emoji, hidden characters or other alphabets                |
| 3. Search             | Our own database gets single words in alphabetical order, not the sentence                                                                                       |
| 4. Every word checked | Each word must be an everyday word or stand in the approved text that was found. A name in that text counts only inside a term ("Parkinson disease")             |
| 5. **New sentence**   | Built from a short fixed list of grammar words and from words **copied out of the approved text**. Other everyday words are left out                             |

Example, with a text about hand hygiene:

| The learner writes                                | Bedrock gets                               |
| ------------------------------------------------- | ------------------------------------------ |
| "Hello, how long should I usually wash my hands?" | `how long should i wash my hands?`         |
| "Does Anna wash hands?"                           | Nothing. Refused: "Anna" cannot be checked |

**So Bedrock can receive only words that staff approved, and grammar.** The learner's sentence stays in the memory of the app. A short question of only such words looks almost the same
before and after. The model accepts only this new sentence; TypeScript refuses anything else.

The page will show what was really asked and which words were left out, because a missing word can change the meaning.

## No traces in logs

| Place                  | Protection                                                                                                                                                             | State                        |
| ---------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------- |
| Application log        | The assistant logs codes and the kind of error, never a message                                                                                                        | ✅ Tested with a marker word |
| Error reports          | **Fault found and corrected in the shared logger:** when the database connection broke, the log held the parameters of the query. This concerned the whole application | ✅ Tested                    |
| Request log (database) | Fixed codes and numbers only                                                                                                                                           | 📋 Test prepared             |
| PostgreSQL server log  | Gets only sorted words, as a parameter. The default setting does not log parameters                                                                                    | 📋 Test prepared; check AWS  |
| Bedrock                | Gets only the new sentence. "Model invocation logging" must stay off                                                                                                   | ⬜ Check in the real account |
| Development server     | Next.js prints calls of server functions in development. The page must use a normal POST request instead, and no question in the address                               | ⬜ Rule for 14.6             |

## Test results

- 58 realistic invented questions about patients, persons, secrets and confidential matters: **all refused**. The rules were improved with these questions, so this alone proves little.
- 30 **new** questions with another text, rules unchanged: 25 refused, 1 harmless one passed, **4 passed that hinted at a real event without a name** ("Who is the resident with gastro in the end
  room?"). A rule for this kind was added afterwards.
- 20 normal questions with that text: 17 answered, **3 refused without need**.
- 20,000 random mixes of words: whatever passed held only grammar and words of the approved text.

## What it cannot do

**This is no guarantee of privacy.** Expect that some sensitive questions pass.

| Still possible                                           | Example                                                  |
| -------------------------------------------------------- | -------------------------------------------------------- |
| A hint at a real event, made only of words from the text | "Can I change the incident report after the shift?"      |
| A name that is also a normal word of the text            | A person called "Long" or "Field"                        |
| A name the text uses like a term                         | "Does Parkinson disease help with walking?" for a person |
| Personal data inside a file that staff approved          | The person who approves must check this                  |

**It also refuses harmless questions:** typing mistakes, "my supervisor", words that are not in the text, other languages. Refused questions count for the daily limit.

**Why not let an AI service find personal data?** It would have to receive the original question first.

## Before live use

- Bedrock "model invocation logging" off and database logging checked in the real account.
- A person tries questions from real work, with invented data, against real training texts.
- The person responsible for privacy in your organization accepts the remaining risk.
