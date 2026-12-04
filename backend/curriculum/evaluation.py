"""Frozen, small-sample retrieval evaluation. Holdout never selects thresholds."""
from collections import defaultdict
from statistics import mean
from .semantic import SearchPolicy,rank,select,graph_addition


def evaluate(data,queries,vectors,query_vectors,policy,*,limit=3):
    allowed={n.id for n in data.nodes};by_id={n.id:n for n in data.nodes};rows=[]
    for q in queries:
        ranks=rank(data,q['text'],allowed,vectors=vectors,query_vector=query_vectors[q['id']])
        primary=select(ranks,policy,limit);selected=primary;edges=[]
        if policy.mode=='hybrid_graph':selected,edges=graph_addition(primary,data.relations,allowed,limit)
        relevant=set(q['relevant_nodes']);expected_sources=set(q['relevant_sources'])
        matched_sources={s for n in selected for s in by_id[n].source_ids}
        mrr=next((1/i for i,n in enumerate(selected,1) if n in relevant),0.0)
        rows.append({'id':q['id'],'group':q['group'],'query':q['text'],'expected_nodes':q['relevant_nodes'],
            'selected':selected,'primary':primary,'expanded':[n for n in selected if n not in primary[:2]] if edges else [],
            'recall_at_3':len(set(selected)&relevant)/len(relevant) if relevant else None,
            'mrr':mrr if relevant else None,'source_hit':bool(expected_sources&matched_sources) if relevant else None,
            'false_accept':bool(selected) if not relevant else None,'accepted':bool(selected),
            'irrelevant_selected':len(set(selected)-relevant),'ranks':ranks[policy.mode]})
    return rows


def metrics(rows):
    positive=[r for r in rows if r['mrr'] is not None];negative=[r for r in rows if r['false_accept'] is not None]
    avg=lambda rs,k:mean(r[k] for r in rs) if rs else 0.0
    groups=defaultdict(list)
    for r in rows:groups[r['group']].append(r)
    gp=[v for v in groups.values() if v[0]['mrr'] is not None];gn=[v for v in groups.values() if v[0]['false_accept'] is not None]
    return {'queries':len(rows),'positive_queries':len(positive),'negative_queries':len(negative),
        'recall_at_3':avg(positive,'recall_at_3'),'mrr':avg(positive,'mrr'),'source_hit_rate':avg(positive,'source_hit'),
        'false_accept_rate':avg(negative,'false_accept'),'answerable_accept_rate':avg(positive,'accepted'),
        'group_mrr':mean(avg(v,'mrr') for v in gp) if gp else 0.0,
        'group_false_accept_rate':mean(avg(v,'false_accept') for v in gn) if gn else 0.0,
        'mean_irrelevant_selected':avg(rows,'irrelevant_selected')}


def calibrate(data,dev,vectors,qvectors,settings):
    if any(q['split']!='dev' for q in dev):raise ValueError('Holdout cannot calibrate')
    chosen={}
    for mode in ('lexical','dense','hybrid','hybrid_graph'):
        grid=settings['lexical_threshold_grid' if mode=='lexical' else 'dense_threshold_grid']
        candidates=[]
        for threshold in grid:
            policy=SearchPolicy(mode=mode,threshold=float(threshold))
            result=metrics(evaluate(data,dev,vectors,qvectors,policy))
            balanced=(result['answerable_accept_rate']+1-result['false_accept_rate'])/2
            candidates.append(((balanced,result['mrr'],-result['false_accept_rate'],threshold),policy))
        chosen[mode]=max(candidates,key=lambda pair:pair[0])[1].__dict__
    return chosen


def report(data,queries,vectors,qvectors,policies):
    holdout=[q for q in queries if q['split']=='holdout']
    results={mode:{'policy':p,'rows':evaluate(data,holdout,vectors,qvectors,SearchPolicy(**p))}
             for mode,p in policies.items()}
    for value in results.values():value['metrics']=metrics(value['rows'])
    # Show the untouched M10A threshold too; calibrating lexical must be visible.
    baseline=evaluate(data,holdout,vectors,qvectors,SearchPolicy())
    results['m10a_lexical_raw']={'policy':SearchPolicy().__dict__,'rows':baseline,'metrics':metrics(baseline)}
    base=results['lexical'];base_rows={r['id']:r for r in base['rows']}
    recommendations=[]
    for mode in ('dense','hybrid','hybrid_graph'):
        current=results[mode]
        chinese_improved={r['group'] for r in current['rows'] if r['mrr'] is not None
            and any('\u3400'<=c<='\u9fff' for c in r['query']) and r['mrr']>base_rows[r['id']]['mrr']}
        m,b=current['metrics'],base['metrics']
        accepted=m['group_mrr']>=b['group_mrr'] and m['group_false_accept_rate']<=b['group_false_accept_rate'] and bool(chinese_improved)
        recommendations.append({'mode':mode,'meets_demo_gate':accepted,'improved_chinese_groups':sorted(chinese_improved)})
    eligible=[r['mode'] for r in recommendations if r['meets_demo_gate']]
    selected=max(eligible,key=lambda mode:results[mode]['metrics']['group_mrr']) if eligible else 'lexical'
    return {'methods':results,'recommendations':recommendations,'recommended_mode':selected,
            'scope':'Constructed 8-node demo only. No production or teaching-effect claim.'}
