// The Admin SDK app and the `bridge` Firestore database, shared by every module that needs them.
import { getApps, initializeApp } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';

export const app = getApps()[0] ?? initializeApp();
// The database id must match firestore[0].database in firebase.json, which is the source the deploy reads.
export const db = getFirestore(app, 'bridge');
