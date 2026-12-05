import {setGlobalOptions} from "firebase-functions";

setGlobalOptions({maxInstances: 10});

export {whatsappProxy} from "./handlers/whatsappProxy.js";
export {
  assistantApi,
  onFamilyMemberRemoved,
} from "./handlers/assistantPortal.js";
