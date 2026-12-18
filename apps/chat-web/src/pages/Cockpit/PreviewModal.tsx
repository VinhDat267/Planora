// Source: AppStagePage.tsx preview-modal and PREVIEW content frame. No fabricated identifiers or resolved values.
import { useRef } from 'react';
import type { ActivePlan, PlanStep,ServiceInfo } from '../../types';
import { PreviewContents } from './PreviewContents';
import { servicePalette,serviceName,serviceId } from './presentation';
import { useDialogFocus } from './useDialogFocus';
export function PreviewModal({step,services,labels,sender,plan,destination,onClose}:{step:PlanStep;services:ServiceInfo[];labels?:Record<string,string>;sender?:string;plan?:{connections?:ActivePlan['connections']}|null;destination:(step:PlanStep,labels?:Record<string,string>)=>string;onClose:()=>void}){const dialog=useRef<HTMLDivElement>(null);useDialogFocus(dialog,onClose,`preview-${step.id}`);return (<div ref={dialog} tabIndex={-1} aria-label="Xem trước nội dung" id="preview-modal" className="fixed inset-0 z-50 bg-black/40 flex items-center justify-center p-4" role="dialog" aria-modal="true" aria-labelledby="preview-modal-title" onMouseDown={event=>{if(event.target===event.currentTarget)onClose();}}>
        <div id="preview-modal-box" className="bg-white rounded-2xl max-w-xl w-full border border-[#E6DED3] shadow-2xl overflow-hidden flex flex-col max-h-[85vh]">
          <div className="px-5 py-3.5 border-b border-[#EAEAE4] flex items-center justify-between bg-[#F8F4EE]">
            <div className="flex items-center gap-2">
              <span id="preview-service-tag" className={`px-2 py-0.5 rounded text-xs font-semibold ${servicePalette(serviceId(step.tool)).previewBadge ?? servicePalette(serviceId(step.tool)).badge}`}>
                {serviceName(serviceId(step.tool),services,plan?.connections?.bindings)}
              </span>
              <h3 id="preview-modal-title" className="font-sans font-semibold text-sm sm:text-base text-[#1a0e08]">
                Xem trước nội dung
              </h3>
            </div>
            <button type="button" onClick={onClose} className="p-1.5 rounded-lg text-[#6A5F56] hover:text-[#1a0e08] hover:bg-neutral-200/70 transition-colors" aria-label="Đóng Xem trước nội dung">
              {' '}
              <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M6 18L18 6M6 6l12 12" />
              </svg>
              {' '}
            </button>
          </div>
          <div className="p-5 overflow-y-auto v3-space-y-4 text-xs sm:text-sm text-[#1a0e08]" id="preview-modal-content">
            {step.tool.startsWith('gmail.') && sender && <p className="break-words text-[#51463E]">Gửi từ: {sender}</p>}
            <PreviewContents step={step} labels={labels} connections={plan?.connections} destination={destination(step,labels)}/>
          </div>
          <div className="px-5 py-3 border-t border-[#EAEAE4] bg-[#F8F4EE] flex justify-end">
            <button type="button" onClick={onClose} className="px-4 py-2 bg-[#1a0e08] hover:bg-black text-white text-xs font-semibold rounded-xl transition-colors">
              {" Đóng xem trước "}
            </button>
          </div>
        </div>
      </div>);}
