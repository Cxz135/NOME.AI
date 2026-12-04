import type { FastifyInstance, HTTPMethods } from 'fastify'
import { fail } from '../../common/http/envelope.js'

// Explicit protocol routes, not natural-language inference. No legacy handler is mounted.
export function retiredLearningRoutes(app:FastifyInstance){
  const routes:[HTTPMethods|HTTPMethods[],string][]=[
    ['GET','/api/student/bootstrap'],['GET','/api/bank/questions'],['POST','/api/sessions'],['POST','/api/errors/batch'],['POST','/api/errors/:id/redo'],
    ['POST','/api/errors/:id/verification'],['PATCH','/api/errors/:id'],
    ['POST','/api/errors/:id/variant'],['POST','/api/questions/:id/variant'],
    [['POST','PATCH'],'/api/tasks'],['PATCH','/api/tasks/:id'],['POST','/api/tasks/:id/adjustment-request'],
    ['POST','/api/learner-state-reports'],['GET','/api/learner-state-reports/current'],
    ['GET','/api/student/profile'],['GET','/api/student/dashboard'],
    ['GET','/api/summary/:id'],['GET','/api/bank/recommendations'],['GET','/api/bank/similar/:id'],
    ['GET','/api/exercise-sets/:id'],['GET','/api/bank/exercise/:id'],
    ['POST','/api/learning/practices'],['POST','/api/learning/practices/:id/episodes'],
    ['POST','/api/learning/episodes/:id/commands'],
  ]
  for(const [method,url] of routes)app.route({method,url,handler:async(_,reply)=>
    reply.code(410).send(fail('LEARNING_ENTRY_RETIRED','旧学习入口已停用，请使用学习工作台；旧记录仍可查阅。'))})
}
