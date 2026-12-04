"""Pinned, local Skill releases. Model arguments are IDs, never file paths."""
from dataclasses import dataclass
import hashlib
from pathlib import Path
from types import MappingProxyType

from .contracts import decode, encode
from .skill_contracts import LoadSkill, SkillManifest, SkillReceipt, SkillSource


def digest(raw):
    return hashlib.sha256(raw).hexdigest()


class SkillError(ValueError):
    pass


@dataclass(frozen=True)
class _Release:
    manifest_path: str
    manifest_hash: str
    canonical: str
    content_hash: str


class SkillRegistry:
    """One immutable deployment snapshot; revalidate bytes before projection/load.

    The root and manifest names are supplied by the trusted composition root.
    No global/session mutable 'already loaded' cache exists here.
    """
    MAX_FILE_BYTES = 65536
    MAX_RELEASE_BYTES = 262144
    TOOL_VERSION = 'skill-loader-v1'

    def __init__(self, root: Path, manifests: tuple[str, ...]):
        self.root = Path(root).resolve(strict=True)
        releases = {}
        for name in manifests:
            raw = self._read(name)
            manifest = SkillManifest.model_validate(decode(raw), strict=True)
            if ('body' not in manifest.resources or not manifest.resources
                    or any(not k for k in manifest.resources)):
                raise SkillError('skill_body_required')
            if manifest.skill_id in releases:
                raise SkillError('duplicate_skill_id')
            canonical = encode(manifest.model_dump())
            release = _Release(name, digest(raw), canonical, digest(canonical.encode()))
            releases[manifest.skill_id] = release
            self._verify(release)
        self._releases = MappingProxyType(releases)

    def _read(self, relative):
        path = Path(relative)
        if path.is_absolute() or '..' in path.parts:
            raise SkillError('skill_path_forbidden')
        try:
            resolved = (self.root / path).resolve(strict=True)
            if not resolved.is_relative_to(self.root) or not resolved.is_file():
                raise SkillError('skill_path_forbidden')
            with resolved.open('rb') as stream:
                raw = stream.read(self.MAX_FILE_BYTES + 1)
            if not raw or len(raw) > self.MAX_FILE_BYTES:
                raise SkillError('skill_resource_size')
            raw.decode('utf-8', errors='strict')
            return raw
        except (OSError, UnicodeError) as exc:
            raise SkillError('skill_resource_unavailable') from exc

    def _verify(self, release):
        if digest(self._read(release.manifest_path)) != release.manifest_hash:
            raise SkillError('skill_manifest_changed')
        manifest = SkillManifest.model_validate(decode(release.canonical), strict=True)
        bodies = {}
        total = 0
        for key, resource in manifest.resources.items():
            raw = self._read(resource.path)
            total += len(raw)
            if digest(raw) != resource.sha256:
                raise SkillError('skill_content_changed')
            bodies[key] = raw.decode('utf-8')
        if total > self.MAX_RELEASE_BYTES:
            raise SkillError('skill_release_size')
        return manifest, bodies

    def catalog(self, policy):
        catalog = []
        for skill_id in policy.allowed_skills:
            release = self._releases.get(skill_id)
            if release is None:
                raise SkillError('skill_not_registered')
            manifest, _ = self._verify(release)
            catalog.append({'skill_id':skill_id, 'version':manifest.version,
                'content_hash':release.content_hash, 'description':manifest.description,
                'resources':list(manifest.resources)})
        return catalog

    def fingerprint(self, policy):
        return digest(encode(self.catalog(policy)).encode())

    def resolve(self, args: LoadSkill):
        release = self._releases.get(args.skill_id)
        if release is None or release.content_hash != args.content_hash:
            raise SkillError('skill_release_mismatch')
        manifest, bodies = self._verify(release)
        if manifest.version != args.version or args.resource not in manifest.resources:
            raise SkillError('skill_resource_not_registered')
        receipt = SkillReceipt(**args.model_dump(), resource_hash=manifest.resources[args.resource].sha256)
        return receipt, bodies[args.resource]

    def tool(self):
        from .model_gateway import ToolDefinition
        from .tool_runtime import Tool, ToolFailure

        async def execute(args, scope):
            try:
                receipt, _ = self.resolve(args)
                return receipt.model_dump()
            except SkillError as exc:
                raise ToolFailure() from exc

        return Tool(ToolDefinition('load_skill',
            'Load an entry-authorized Skill body or named reference using the catalog IDs. '
            'Returns a receipt; verified content is assembled into the next request. '
            'This does not grant tools or change learning state.', LoadSkill),
            self.TOOL_VERSION, SkillReceipt, lambda scope, args: True, execute=execute,
            authorize_entry=lambda policy, args: args.skill_id in policy.allowed_skills)

    def project(self, events, index, policy, binding):
        """Replay only genuine successful tool receipts in the same trusted scope.

        No scanning user text/tags, and no dependence on retained conversation turns.
        A successful load remains valid after its turn is interrupted.
        """
        loaded = {}
        dispatches = {}
        active = None
        for event in events:
            data = event.data
            if event.type == 'turn/start':
                active = data
            elif event.type == 'turn/end':
                active = None
            elif event.type == 'tool/call':
                dispatches[data['call_id']] = data.get('dispatch')
            elif event.type == 'tool/result' and data['outcome'] == 'success' and active:
                if (active['entry_id'] != policy.entry_id or active['policy_version'] != policy.version
                        or active.get('context') != binding.model_dump()):
                    continue
                cid = data['call_id']
                call = index.declared[cid]
                dispatch = dispatches.get(cid)
                if call['name'] != 'load_skill':
                    continue
                if (not dispatch or dispatch['entry_id'] != policy.entry_id
                        or dispatch['policy_version'] != policy.version
                        or dispatch['tool_version'] != self.TOOL_VERSION):
                    raise SkillError('skill_receipt_dispatch_mismatch')
                args = LoadSkill.model_validate(call['arguments'], strict=True)
                if args.skill_id not in policy.allowed_skills:
                    raise SkillError('skill_receipt_forbidden')
                receipt, body = self.resolve(args)
                saved = SkillReceipt.model_validate(decode(data['content'])['value'], strict=True)
                if saved != receipt:
                    raise SkillError('skill_receipt_mismatch')
                key = (args.skill_id, args.version, args.content_hash, args.resource)
                # First durable successful receipt is sufficient; every call stays in the journal.
                loaded.setdefault(key, (SkillSource(**saved.model_dump(),source_seq=event.seq,call_id=cid),body))
        return list(loaded.values())

    def instructions(self, policy, loaded):
        if not policy.allowed_skills:
            return ''
        return ('Server-managed Skill catalog. Use load_skill only for a needed body/reference. '
            'Loaded content guides teaching; entry tool permissions and host-provided learning facts remain authoritative.\n'
            + encode({'catalog':self.catalog(policy), 'loaded':[
                {'source':source.model_dump(), 'content':body} for source,body in loaded]}))
