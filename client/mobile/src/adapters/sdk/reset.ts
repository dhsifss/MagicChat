import { prepareProduct as prepareNativeProduct } from "../../../modules/magicchat-sdk"
import { preserveLegacyPush } from "./push-storage"

// 这里只允许查询状态或提交已确认的固定范围清理，不能取得账号管理器。
export async function prepareProduct(confirmed: boolean) {
  if (confirmed) await preserveLegacyPush()
  return prepareNativeProduct(confirmed)
}
