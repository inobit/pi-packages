/**
 * @inobit/pi-todo — TypeBox 参数 schema（6 核心参数）。
 *
 * 各参数 description 合计须 ≤ 270 chars（侵入性预算），完整预算见 todo.ts 顶部常量注释。
 * 用 Type.Unsafe 生成 { type: "string", enum: [...] } 保证 Google API 兼容（Type.Union/Type.Literal 不兼容）。
 * 不直接用 @earendil-works/pi-ai 的 StringEnum：pi 1.12 起其主入口返回 pi-schema 类型，
 * 开发期 typecheck 无法与 TypeBox Static 对齐（运行时扩展虚拟模块才换成 TypeBox 版）。
 */

import { Type, type Static, type TUnsafe } from "typebox";
import { PUBLIC_STATUSES } from "./state.ts";

function stringEnum<T extends readonly string[]>(
	values: T,
	options?: { description?: string },
): TUnsafe<T[number]> {
	return Type.Unsafe<T[number]>({
		type: "string",
		enum: [...values],
		...(options?.description ? { description: options.description } : {}),
	});
}

export const ACTIONS = ["create", "update", "list", "get", "delete", "clear"] as const;

export const TodoParams = Type.Object({
	action: stringEnum([...ACTIONS], { description: "Action to perform" }),
	subject: Type.Optional(
		Type.String({ description: "Task title (imperative, short); required for create" }),
	),
	description: Type.Optional(Type.String({ description: "Task details (create/update)" })),
	status: Type.Optional(
		stringEnum([...PUBLIC_STATUSES], { description: "Target status (update) or filter (list)" }),
	),
	activeForm: Type.Optional(
		Type.String({ description: "Label while in progress, e.g. 'writing tests' (update)" }),
	),
	id: Type.Optional(Type.Number({ description: "Task id (required for update/get/delete)" })),
}, { additionalProperties: false });

export type TodoParamsType = Static<typeof TodoParams>;