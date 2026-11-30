// The Admin SDK app and the `bridge` Firestore database, shared by every module that needs them.
// (In the spike these lived in router.ts; the tRPC router arrives with F003/F012.)
import { getApps, initializeApp } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';

export const app = getApps()[0] ?? initializeApp();
export const db = getFirestore(app, 'bridge');
