"""Authenticated service-to-service ingress; no browser-origin fact assertion."""
import hmac
from fastapi import APIRouter, Depends, Header, HTTPException
from .contracts import LearningFactRequest
from .inbox import FactConflict

router=APIRouter()


def get_token():
    from app import main
    return main.config.learning_fact_token if main.config is not None else ''


def get_store():
    from app import main
    if main.insight_store is None:
        raise HTTPException(503,'Learning fact store unavailable')
    return main.insight_store


def authorize(authorization:str|None=Header(default=None),token=Depends(get_token)):
    if not token:
        raise HTTPException(503,'Learning fact delivery is not configured')
    if not hmac.compare_digest((authorization or '').encode(),f'Bearer {token}'.encode()):
        raise HTTPException(401,'Unauthorized')


@router.post('/agent/learning-facts/v2',dependencies=[Depends(authorize)])
@router.post('/agent/learning-facts/v3',dependencies=[Depends(authorize)])
async def record_fact(body:LearningFactRequest,store=Depends(get_store)):
    try:
        result=await store.append_learning_fact_v2(body.event)
    except FactConflict:
        raise HTTPException(409,'Conflicting learning fact') from None
    return {'code':0,'message':'ok','data':result}
