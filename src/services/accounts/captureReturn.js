// Imported first in bootApp: takes a Redstring account sign-in result out of
// the address bar before any other module can read it. See accountsClient.js.
import { captureWebReturn } from './accountsClient.js';

captureWebReturn();
