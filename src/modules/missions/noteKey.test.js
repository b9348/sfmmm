import { expect, it } from 'vitest'
import { noteKey } from './noteKey'

it('沿用试用版备注，Windows 文件名大小写和禁用状态不影响同一路径', () => {
  expect(noteKey('C:\\Mods\\Example.DLL', false)).toBe('sfmmm.preview.note.v1.file:c:/mods/example.dll')
  expect(noteKey('C:/Mods/Example[ban]dll', false)).toBe(noteKey('C:/mods/example.dll', false))
})

it('不同目录和同名文件夹不共用备注', () => {
  expect(noteKey('C:/Mods/X', true)).not.toBe(noteKey('C:/Mods/X', false))
  expect(noteKey('C:/Mods/X', true)).not.toBe(noteKey('D:/Mods/X', true))
  expect(noteKey('C:/Mods/X[ban]dll', true)).not.toBe(noteKey('C:/Mods/X.dll', true))
})
