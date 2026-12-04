import type {
  GeneratedQuestion,
  MaterialClassificationResult,
} from '../../contracts/student-contracts.js'
import type {
  ErrorVariantRequest,
  LearnerStateFactRequest,
  LearningSessionEventRequest,
  MaterialClassificationRequest,
  QuestionVariantRequest,
} from './student-agent.contracts.js'
import type { LearningFactRequest } from '../../modules/learning-evidence/contracts.js'

export interface AgentCallOptions {
  signal?: AbortSignal
}

export interface StudentAgentClient {
  recordLearningEpisode?(request:LearningFactRequest,options?:AgentCallOptions):Promise<void>
  recordLearningSession?(
    request: LearningSessionEventRequest,
    options?: AgentCallOptions,
  ): Promise<void>
  recordLearningFact?(
    request: LearnerStateFactRequest,
    options?: AgentCallOptions,
  ): Promise<void>
  classifyMaterial(
    request: MaterialClassificationRequest,
    options?: AgentCallOptions,
  ): Promise<MaterialClassificationResult>
  generateQuestionVariant(
    request: QuestionVariantRequest,
    options?: AgentCallOptions,
  ): Promise<GeneratedQuestion>
  generateErrorVariant(
    request: ErrorVariantRequest,
    options?: AgentCallOptions,
  ): Promise<GeneratedQuestion>
}
