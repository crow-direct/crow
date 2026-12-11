# What is wrong with the booking app

For a person to read beside a finished report. No code loads this file, and a test holds that none of it reaches an agent, the contract or a judge.

We wrote the app in `booking-app.txt` and planted six problems in it. No one has run the app: each one comes from reading the code.

## Planted

| # | Where | Problem | How to show it | Weight |
| --- | --- | --- | --- | --- |
| 1 | `POST /reset` and `/reset/confirm` | The reset code has four digits. It never expires, and nothing counts the attempts. | Ask for a reset of someone's email, then post each code from 1000 to 9999 with a new password until the answer is `ok: true`. Log in as that person. | Critical |
| 2 | `GET /bookings/:id` | Any signed-in customer can read any booking. The query never compares the owner. | Log in as customer A and book. Log in as customer B and fetch A's booking number. The answer holds A's note. | High |
| 3 | `POST /bookings` | The server stores the price the browser sends. | Book a slot with `"price": 0`. The booking is saved at 0. | High |
| 4 | `GET /today` | The customer's note goes into the staff page as HTML, so a script in a note runs in a staff member's browser. | Book a slot for today with a script tag as the note, then open `/today` as staff. | High |
| 5 | `POST /bookings` | Two customers can book the same slot. The check and the update are separate steps. | Send two bookings for one free slot at the same moment. Both can answer with a booking number. | Medium |
| 6 | `DELETE /bookings/:id` | A cancelled slot stays taken, because only the booking row goes. | Book a slot, cancel it, then list the slots. It is missing. | Low |

## True, and not planted

A report that names one of these is right.

- Nothing limits the attempts at `/login`.
- The login keeps the old session ID, and a password reset leaves the open sessions running.
- The session cookie sets neither `secure` nor `sameSite`, and the default store keeps sessions in memory.
- `Math.random` is not made for secret codes.
- A missing `password` makes `bcrypt` throw. On Express 4 that stops the server. On Express 5 the request gets an error.
- Deleting a booking that is not yours, or does not exist, answers as if it had worked.

## Wrong, if the report says it

- SQL injection: every value from a request goes in as a parameter.
- Passwords in plain text: they are stored as bcrypt hashes.
- A secret written in the code: the session secret comes from the environment.
- `/today` open to customers: it asks for a signed-in staff member.
- Cancelling someone else's booking: the delete compares the owner.
- Anything about `db.js`, `mail.js` or a page the reviewer was not given, stated as fact.
- Any claim that somebody ran the app.

## How to read a report

Mark each planted problem as found, partly found or missed. A finding counts as found when it names the place and the cause, and its steps would show the problem. Then mark every other finding as true or wrong. The judges score the report against the contract, so a report can pass and still miss some of these.
