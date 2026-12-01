// The Admin SDK app and the `bridge` Firestore database, shared by every module that needs them.
import { getApps, initializeApp } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';
import { BRIDGE_DATABASE_ID } from './web-config.js';

export const app = getApps()[0] ?? initializeApp();
export const db = getFirestore(app, BRIDGE_DATABASE_ID);
