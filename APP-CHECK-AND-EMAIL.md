# SafeSpace sign-in rollout

Deploy the server and Firestore rules before distributing the new app. Start with a staging project or isolated test accounts. Configure email before deployment. Updated clients always require a code for an unverified sign-in. No app update can add a code screen to phones still running the previous version.

## 1. Register the app

1. Confirm the Firebase project. The local backend default is `emotional-support-app-6cb9b`. Confirm that the app, Vercel Firebase service account and Firestore database point to that same project.
2. In Google Play Console, open SafeSpace → App integrity → Play Integrity API. Link the same Google Cloud project. In Firebase Console → Security → App Check → Apps, register Android `com.supportapp` with Play Integrity. Use the **Play app signing** SHA-256 from Play Console for Play installs. The local APK signing SHA-256 is `D6:10:41:7F:F4:BC:59:AE:18:50:93:20:19:DD:47:41:2B:BD:6C:F1:0A:1C:9A:D1:83:66:FA:D6:B0:2A:F7:99`. Add the relevant signing fingerprints in Firebase Project settings. A sideloaded APK may fail Play recognition even with the right certificate. Use a Play internal testing track to validate the release. See [Play Integrity setup](https://firebase.google.com/docs/app-check/android/play-integrity-provider).
3. For iOS, register the iOS Firebase app with DeviceCheck and supply its Apple DeviceCheck private key in Firebase. On a Mac install pods in ios, confirm the Google configuration and URL scheme, and test a signed build on an iPhone. See [DeviceCheck](https://firebase.google.com/docs/app-check/ios/devicecheck-provider) and [React Native Firebase](https://rnfirebase.io/app-check/usage).
4. For local debug builds only, register the development device's debug token under App Check → Manage debug tokens. Keep debug tokens private. Never put one into a release build.
5. In Google Cloud IAM, grant **Firebase App Check Token Verifier** to the backend service account named by `FIREBASE_CLIENT_EMAIL` before switching on replay protection. See [Firebase custom backend verification](https://firebase.google.com/docs/app-check/custom-resource-backend). Keep Firebase product enforcement off during migration.

## 2. Configure outgoing email

### One Gmail inbox for OTP and customer care

1. Confirm you control the current SafeSpace support inbox `emotionalsupapp1912@gmail.com`. Use this Gmail account for outgoing codes and incoming customer questions. Keep the administrator's mailbox separate. If you choose another inbox, change SUPPORT_EMAIL in the mobile SRC/constants.ts before distributing a build so its offline fallback is correct.
2. Sign into that account and enable [Google 2-Step Verification](https://myaccount.google.com/signinoptions/two-step-verification). Open [App passwords](https://myaccount.google.com/apppasswords), name the entry SafeSpace OTP and choose Create. Copy the 16-character password directly into Vercel. Spaces are stripped automatically. Never enter your normal Google password. If unavailable, check [Google's eligibility requirements](https://support.google.com/accounts/answer/185833?hl=en). Changing your Google password revokes app passwords.
3. Generate a unique random secret with a password manager, at least 32 random bytes encoded as 64 hex characters. Rotating this secret invalidates outstanding codes.
4. In Vercel → backend project → Settings → Environment Variables, enter the following in the correct deployment environment. Replace the examples. Mark the app password and secret sensitive. Never add them to the mobile app, source control, logs or chat.

| Backend variable | Initial value |
| --- | --- |
| OTP_EMAIL_PROVIDER | gmail |
| GMAIL_USER | Full dedicated Gmail address, including @gmail.com |
| GMAIL_APP_PASSWORD | Google app password, marked sensitive |
| OTP_SECRET | Random secret generated above |
| ENABLE_APP_CHECK | true |
| APP_CHECK_REQUIRED | false |
| APP_CHECK_CONSUME | false |
| APP_CHECK_APP_IDS | Optional comma-separated list of all supported Firebase app IDs. Leave unset until every supported ID is confirmed. The local Android ID is 1:1076175086950:android:e2b0050baee765651a54a7. |

Leave the backend SUPPORT_EMAIL unset for a shared inbox. With OTP_EMAIL_PROVIDER=gmail, GMAIL_USER is the public support address. The app reads it via /api/app-config at startup. If configuration is unavailable, the app uses the address bundled with it. Check the contact links on the OTP, Settings and policy screens from a second account. Send a test support request and reply manually. Never request a user's OTP or password. Support replies and automated codes share Gmail's sending limits.

Gmail needs neither RESEND_API_KEY nor OTP_FROM. Keep the existing OTP_SECRET if already configured. Never publish credentials in the APK or a screenshot. To revoke the sender, remove its app password in Google Account settings.

[Consumer Gmail limits](https://support.google.com/mail/answer/22839?hl=en) can interrupt sending for 1–24 hours after exceeding 500 emails in a day. Spam checks may stop sending earlier. Every resend counts. Test the deployed function before enforcing OTP. Gmail must accept the message before SafeSpace returns success. If delivery fails, check the sending account's security alerts, app password, quotas, network access to smtp.gmail.com on port 465, deployment environment and spam folder. See [Vercel email guidance](https://vercel.com/kb/guide/sending-emails-from-an-application-on-vercel).

### Optional later migration to Resend

Once you own a domain, create a working support mailbox, set Vercel SUPPORT_EMAIL to the new address, update the bundled fallback on the next mobile release and keep the Gmail inbox monitored for older builds. For OTPs, [verify it with Resend](https://resend.com/domains). Set OTP_EMAIL_PROVIDER to resend, RESEND_API_KEY to a sending-only key and OTP_FROM to a verified sender. Redeploy. Existing deployments without OTP_EMAIL_PROVIDER default to Resend. No automatic provider switch occurs on failure.

## 3. Deploy and preview

1. Deploy the reviewed backend to Vercel. Environment changes require a new deployment. Confirm the new backend serves the app before installing the updated client.
2. Compare deployed rules to the local rules and save the existing version for rollback. With the Firebase CLI signed in, run the following from PowerShell for the confirmed project. Substitute the staging ID when testing.

```powershell
Set-Location E:\supportapp-backend
firebase use
firebase deploy --only firestore:rules --project emotional-support-app-6cb9b
```

3. In Firestore Database → Data, create collection `security`, document ID `emailOtp`, field `mode` of type **string**. Use exactly `preview` to start testing. The mobile client cannot write this document. Only `preview` permits legacy requests. A missing document, `off` or an unrecognized value requires a verified session. Preview prompts everyone running the new app, including existing signed-in users, but legacy clients can skip the gate. Preview is for transition only.
4. Optional cleanup in Google Cloud Firestore → Time-to-live. Add policies for collection groups `otpLimits` and `otpSessions`, field `deleteAfter`. Expiration is checked by the server independently of deletion. Verified records have no TTL and remain until account deletion. Budget for Firestore reads, writes, storage and TTL deletes.
5. Test new and existing password accounts, Google registration and login, Google-only admin, restored sessions, cancellation, interrupted registration, wrong and expired codes, resend, login from a second device, chat, purchases and sign-out. Confirm real email arrives and legitimate App Check requests pass. Verify that the old app still works during preview. Test notification broadcasts only with an isolated audience.
6. With the verifier role in place, set `APP_CHECK_CONSUME=true`, redeploy and retest. Only the OTP endpoint uses limited-use tokens. Other signed-in routes use ordinary App Check tokens. Missing tokens remain allowed until strict enforcement. Invalid tokens are rejected when checks are enabled.

## 4. Enforce after adoption

1. Publish an updated build with a higher store version code. The local test APK still has Android version code 2. Allow time for adoption, monitor missing and rejected tokens and provide an update path for users of older versions.
2. Once users can update, set Firestore `security/emailOtp.mode` to `required`. This immediately protects signed-in application APIs and direct Firestore access. Previously unverified sessions must reopen the updated app and verify. No password reset is required.
3. After verifying legitimate devices, set `APP_CHECK_REQUIRED=true` and redeploy. Verify again. Separately enable App Check for Firestore in Firebase Console only after reviewing its metrics for all supported clients. Consider Firebase Authentication enforcement separately after testing every sign-in and recovery flow. Backend flags alone do not turn on Firebase product enforcement.
4. If legitimate users are blocked, check provider metrics and error codes. Revert the affected switch only. Set email mode to `preview` for legacy compatibility. During email outages restore delivery and retry. Never mark a session verified manually. For attestation issues set `APP_CHECK_REQUIRED=false`, disable consumption if necessary and redeploy. To suspend backend checks fully also set `ENABLE_APP_CHECK=false`. Roll back Firebase product enforcement separately. These changes reduce protection.

## Scope

Firebase Auth creates or authenticates the underlying identity first. The extra email check protects SafeSpace data and features. It does not implement native Firebase MFA, change Firebase's emailVerified flag or protect unrelated Firebase Auth operations. The backend uses the signed UID, email, provider and Firebase auth_time in seconds. Token refresh and reopening a verified session need no new email. Two logins for the same account and provider in the same second can share an approval. Email access alone is not an independent factor for Google sign-in or email-based password recovery.

The code consists of six uppercase letters and digits with at least one of each. Lowercase entry works. Codes expire after ten minutes with five attempts. Resend replaces the previous code for that login. The server permits one email per minute and five per hour per address, plus an IP limit of 60 per hour. Provider acceptance does not guarantee inbox delivery. No plaintext codes are stored in Firestore.

## Authentication throttling

The updated app requests permission from POST /api/auth/attempt before sending credentials directly to Firebase. Firestore otpLimits stores counters under keyed hashes with no raw email, password, IP or Google credential. Enable TTL on deleteAfter for cleanup. Counters expire logically even without TTL.

| Action | Same email and IP | Across the IP, including Google |
| --- | --- | --- |
| Login | 5 per 10 minutes | 30 per 10 minutes |
| Register | 3 per hour | 20 per hour |
| Password reset | 3 per hour | 10 per hour |

All attempts count, including successful ones. A 429 response includes Retry-After in seconds. Counters are independent per action. Clients can skip this preliminary call by contacting Firebase directly, so Firebase's own authentication limits still apply. SafeSpace never receives passwords. Keep security/emailOtp.mode set to required so direct Firebase sign-in alone cannot access protected data.

The OTP endpoint independently restricts new sessions at code issuance. Per IP, allow 20 for accounts created within the past hour per hour and 30 for older accounts per 10 minutes. Existing verified sessions and resumed active codes do not consume a new issuance slot. A user has five guesses per challenge and ten wrong guesses across challenges per 10-minute window. Successful verification clears the user's failed-code count.

## Changed files

### Frontend

- [SRC/services/support.ts](E:/supportapp/SRC/services/support.ts)
- [SRC/services/appUpdate.ts](E:/supportapp/SRC/services/appUpdate.ts)
- [SRC/components/UpdatePrompt.tsx](E:/supportapp/SRC/components/UpdatePrompt.tsx)
- [SRC/screens/Settingsscreen.tsx](E:/supportapp/SRC/screens/Settingsscreen.tsx)
- [SRC/screens/Policyscreen.tsx](E:/supportapp/SRC/screens/Policyscreen.tsx)
- [SRC/screens/auth-screen.tsx](E:/supportapp/SRC/screens/auth-screen.tsx)
- [__tests__/access.test.ts](E:/supportapp/__tests__/access.test.ts)

- [App.tsx](E:/supportapp/App.tsx)
- [SRC/api/client.ts](E:/supportapp/SRC/api/client.ts)
- [SRC/navigation/AppNavigator.tsx](E:/supportapp/SRC/navigation/AppNavigator.tsx)
- [SRC/screens/LoginScreen.tsx](E:/supportapp/SRC/screens/LoginScreen.tsx)
- [SRC/screens/RegisterScreen.tsx](E:/supportapp/SRC/screens/RegisterScreen.tsx)
- [firestore.rules](E:/supportapp/firestore.rules)
- [ios/supportapp.xcodeproj/project.pbxproj](E:/supportapp/ios/supportapp.xcodeproj/project.pbxproj)
- [ios/supportapp/AppDelegate.swift](E:/supportapp/ios/supportapp/AppDelegate.swift)
- [jest.setup.js](E:/supportapp/jest.setup.js)
- [SRC/screens/EmailCodeScreen.tsx](E:/supportapp/SRC/screens/EmailCodeScreen.tsx)
- [SRC/services/finishSignIn.ts](E:/supportapp/SRC/services/finishSignIn.ts)
- [__tests__/emailCode.test.tsx](E:/supportapp/__tests__/emailCode.test.tsx)
- [ios/supportapp/supportapp-Bridging-Header.h](E:/supportapp/ios/supportapp/supportapp-Bridging-Header.h)

### Backend

- [src/routes/appConfig.ts](E:/supportapp-backend/src/routes/appConfig.ts)

- [package.json](E:/supportapp-backend/package.json)
- [package-lock.json](E:/supportapp-backend/package-lock.json)
- [firestore.rules](E:/supportapp-backend/firestore.rules)
- [scripts/checkFirestore.cjs](E:/supportapp-backend/scripts/checkFirestore.cjs)
- [src/app.ts](E:/supportapp-backend/src/app.ts)
- [src/middleware/authMiddleware.ts](E:/supportapp-backend/src/middleware/authMiddleware.ts)
- [src/routes/chatSend.ts](E:/supportapp-backend/src/routes/chatSend.ts)
- [src/services/appCheckService.ts](E:/supportapp-backend/src/services/appCheckService.ts)
- [tests/hardening.test.ts](E:/supportapp-backend/tests/hardening.test.ts)
- [APP-CHECK-AND-EMAIL.md](E:/supportapp-backend/APP-CHECK-AND-EMAIL.md)
- [src/routes/emailOtp.ts](E:/supportapp-backend/src/routes/emailOtp.ts)
- [tests/emailOtp.test.ts](E:/supportapp-backend/tests/emailOtp.test.ts)
