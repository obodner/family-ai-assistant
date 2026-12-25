import {setGlobalOptions} from "firebase-functions";

setGlobalOptions({maxInstances: 10});

export {
  assistantApi,
  onFamilyMemberRemoved,
  processAssistantTurnTask,
  processGmailResearchJobTask,
  processReceiptBatchTask,
  processResearchJobTask,
  processRoutineRunTask,
  routineSchedulerTick,
} from "./handlers/assistantPortal.js";
