# Security review of the booking app

This review comes from reading the code. Nobody ran the app.

## 1. A signed-in patient can read anyone's booking

`GET /bookings/:id` looks a booking up by its number only. It never compares the booking's user with the person signed in.

Steps to reproduce:

1. Sign in as patient A and make a booking. The answer holds its number, for example 41.
2. Sign in as patient B.
3. Send `GET /bookings/41` as patient B.

Patient B receives patient A's slot, note and price. The note can hold health details.

Fix: add `AND user = ?` to the query, with the signed-in user's number, as `DELETE /bookings/:id` already does. Let staff read through a route of their own.

## 2. A booking note runs as code in the staff page

`GET /today` puts each note into the page's HTML without escaping it.

Steps to reproduce:

1. As a patient, send `POST /bookings` with a free slot for today and the note `<img src=x onerror="alert(document.domain)">`.
2. As staff, open `/today`.

The browser runs the script in the staff member's session, so a patient can act as staff.

Fix: escape the note before it enters the page, and send a Content-Security-Policy header that blocks inline scripts.

## 3. A reset code can be guessed

`POST /reset` makes a four-digit code, so there are 9,000 of them. `POST /reset/confirm` never counts wrong answers, and the code never expires.

Steps to reproduce:

1. Send `POST /reset` with the victim's email address.
2. Send `POST /reset/confirm` with that address, a new password and each code from 1000 to 9999.
3. One answer reads `{"ok": true}`. Sign in with the new password.

Fix: use a random code of at least 128 bits, let it expire after 15 minutes, and refuse it after five wrong tries.

## 4. The patient sets the price

`POST /bookings` stores the `price` from the request.

Steps to reproduce:

1. Sign in and send `POST /bookings` with a free slot, any note and `"price": 0`.
2. Read the booking back with `GET /bookings/:id`.

The booking shows a price of 0.

Fix: take the price from the slot or the service in the database, and ignore the one in the request.
