"""分组路由 - 分组 CRUD、成员管理"""
from fastapi import APIRouter, Depends, HTTPException, status
from pydantic import BaseModel

from deps import get_group_service, verify_token
from models.schemas import GroupCreate, GroupUpdate
from services.group import GroupService

router = APIRouter(
    prefix="/groups", tags=["分组"], dependencies=[Depends(verify_token)]
)


@router.get("")
def list_groups(
    search: str = "",
    svc: GroupService = Depends(get_group_service),
):
    """获取所有分组 (支持按子号邮箱搜索)"""
    return {"groups": svc.get_all(search=search)}


@router.get("/summary")
def groups_summary(svc: GroupService = Depends(get_group_service)):
    """组页汇总条: 组数/母号/成员/空位/白号库存(已登录)。"""
    return svc.summary()


@router.get("/{group_id}")
def get_group(group_id: int, svc: GroupService = Depends(get_group_service)):
    """获取分组详情（含成员）"""
    group = svc.get_with_accounts(group_id)
    if not group:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="分组不存在")
    return group


@router.post("", status_code=status.HTTP_201_CREATED)
def create_group(
    data: GroupCreate,
    svc: GroupService = Depends(get_group_service),
):
    """创建分组"""
    group_id = svc.create(name=data.name, notes=data.notes)
    return {"id": group_id, "message": "分组创建成功"}


@router.put("/{group_id}")
def update_group(
    group_id: int,
    data: GroupUpdate,
    svc: GroupService = Depends(get_group_service),
):
    """更新分组"""
    svc.update(
        group_id=group_id,
        name=data.name,
        main_account_id=data.main_account_id,
        notes=data.notes,
    )
    return {"message": "分组更新成功"}


@router.delete("/{group_id}")
def delete_group(
    group_id: int, svc: GroupService = Depends(get_group_service)
):
    """删除分组"""
    svc.delete(group_id)
    return {"message": "分组删除成功"}


@router.post("/{group_id}/accounts/{account_id}")
def add_account(
    group_id: int,
    account_id: int,
    svc: GroupService = Depends(get_group_service),
):
    """将账号添加到分组"""
    try:
        svc.add_account(group_id, account_id)
        return {"message": "账号已添加到分组"}
    except ValueError as e:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(e))


@router.delete("/accounts/{account_id}")
def remove_account(
    account_id: int,
    svc: GroupService = Depends(get_group_service),
):
    """将账号从分组移除"""
    svc.remove_account(account_id)
    return {"message": "账号已从分组移除"}


@router.put("/{group_id}/main-account/{account_id}")
def set_main_account(
    group_id: int,
    account_id: int,
    svc: GroupService = Depends(get_group_service),
):
    """设置分组主号"""
    try:
        svc.set_main_account(group_id, account_id)
        return {"message": "主号设置成功"}
    except ValueError as e:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(e))



class PullRequest(BaseModel):
    account_ids: list[int]
    auto_rt: bool | None = None  # None=跟随设置开关(默认开)


@router.post("/{group_id}/pull")
async def pull_to_group(group_id: int, data: PullRequest):
    """勾选白号拉入本组: 邀请+自动接受+自动取RT。"""
    if not data.account_ids:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="account_ids 不能为空")
    from services.family_pull import pull_accounts_to_group
    try:
        return await pull_accounts_to_group(group_id, data.account_ids, auto_rt=data.auto_rt)
    except ValueError as e:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(e))


@router.get("/{group_id}/operation-logs")
def group_operation_logs(group_id: int, limit: int = 100):
    from services.operation_log import list_operation_logs
    return {"logs": list_operation_logs(group_id=group_id, limit=limit)}


class ReplaceMemberRequest(BaseModel):
    old_account_id: int
    new_account_id: int
    auto_rt: bool | None = None


@router.post("/{group_id}/replace-member")
async def replace_member(group_id: int, data: ReplaceMemberRequest,
                         svc: GroupService = Depends(get_group_service)):
    """半自动轮换: 失效成员移出本地组关系, 从白号池补一个拉进来。"""
    from services.operation_log import log_operation
    svc.remove_account(data.old_account_id)
    log_operation("replace", account_id=data.old_account_id, group_id=group_id,
                  success=True, message=f"轮换移出, 补入账号 #{data.new_account_id}")
    from services.family_pull import pull_accounts_to_group
    try:
        return await pull_accounts_to_group(group_id, [data.new_account_id], auto_rt=data.auto_rt)
    except ValueError as e:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(e))


class MigrateRequest(BaseModel):
    target_group_id: int
    account_ids: list[int] | None = None  # 不传=本组全部成员(除母号)
    auto_rt: bool | None = None


@router.post("/{group_id}/migrate-members")
async def migrate_members(group_id: int, data: MigrateRequest,
                          svc: GroupService = Depends(get_group_service)):
    """母号过期后成员批量迁移到新母号的组 (手动触发)。"""
    from services.operation_log import log_operation
    source = svc.get_with_accounts(group_id)
    if not source:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="源分组不存在")
    ids = data.account_ids or [a["id"] for a in source.get("accounts", [])
                               if a["id"] != source.get("main_account_id")]
    for aid in ids:
        svc.remove_account(aid)
        log_operation("migrate", account_id=aid, group_id=data.target_group_id,
                      success=True, message=f"从组 #{group_id} 迁移到组 #{data.target_group_id}")
    from services.family_pull import pull_accounts_to_group
    try:
        return await pull_accounts_to_group(data.target_group_id, ids, auto_rt=data.auto_rt)
    except ValueError as e:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(e))
